import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Capsule, PolicyViolationError, UnknownOutcomeError } from "@capsule-sdk/core";
import { describe, expect, it, vi } from "vitest";
import { cloudRun } from "./index.js";

const name = "projects/proj/locations/us-central1/services/api";
const image = `us-central1-docker.pkg.dev/proj/images/api@sha256:${"0".repeat(64)}`;
const accessToken = "synthetic-token";
const location = "us-central1";
const sentinel = "synthetic-inline-value";
const responseLosses = ["timeout", "socket-close", "truncated-response"] as const;
const ref = (secret: string, version: string) => ({ valueSource: { secretKeyRef: { secret, version } } });
const spec = {
  id: "api",
  providerOptions: { secretEnv: { TOKEN: { secret: "service-token", version: "4" }, NEW: { secret: "new-token", version: "2" } } }
};

describe("Cloud Run secret environment update", () => {
  it.each(responseLosses)("observes an accepted PATCH after %s", async (loss) => {
    const existingEnv = [
      { name: "INLINE", value: sentinel },
      { name: "KEEP", ...ref("keep-token", "2") },
      { name: "TOKEN", ...ref("service-token", "3") }
    ];
    const container = {
      image,
      command: ["node"],
      args: ["server.js"],
      workingDir: "/app",
      ports: [{ name: "http1", containerPort: 8080 }],
      volumeMounts: [{ name: "data", mountPath: "/data" }],
      startupProbe: { tcpSocket: { port: 8080 } },
      livenessProbe: { httpGet: { path: "/live", port: 8080, httpHeaders: [{ name: "X-Probe", value: "health" }] } },
      resources: { limits: { cpu: "1", memory: "512Mi" }, cpuIdle: true, startupCpuBoost: false }
    };
    const volumes = [{ name: "data", emptyDir: { medium: "MEMORY" } }];
    const live = {
      name,
      etag: '"before"',
      reconciling: false,
      template: { volumes, serviceAccount: "fixture@proj.iam.gserviceaccount.com", containers: [{ ...container, env: existingEnv, buildInfo: {} }] }
    };
    type Patch = { name: string; etag: string; template: typeof live.template };
    const requests: Array<Patch & { mask: string | null; forceNewRevision: string | null }> = [];
    const external = { name: "EXTERNAL", value: "concurrent-update" };
    let reads = 0;
    let closeResponse: (() => void) | undefined;
    const server = createServer(async (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET") {
        reads++;
        res.end(JSON.stringify(live));
        // A different client changes the desired template between the first GET and PATCH.
        if (reads === 1) {
          live.etag = '"concurrent"';
          live.template.containers[0]!.env = [...existingEnv, external];
        }
        return;
      }
      let payload = "";
      for await (const chunk of req) payload += String(chunk);
      const body = JSON.parse(payload) as Patch;
      const query = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
      requests.push({ ...body, mask: query.get("updateMask"), forceNewRevision: query.get("forceNewRevision") });
      if (body.etag !== live.etag) {
        res.statusCode = 409;
        res.end(JSON.stringify({ error: { status: "ABORTED", message: sentinel } }));
        return;
      }
      live.etag = '"accepted"';
      live.template.containers = body.template.containers;
      live.reconciling = true;
      // Accept the mutation and lose the HTTP response. The new client only has the input spec.
      if (loss === "socket-close") req.socket.destroy();
      if (loss === "truncated-response") {
        closeResponse = () => req.socket.destroy();
        res.writeHead(200, { "content-length": "100" });
        res.write('{"name":');
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2`;
    const fetchFixture: typeof fetch = async (url, init) => {
      const response = await fetch(url, init);
      // Ensure the native fetch has received the success headers before breaking the stream.
      if (loss === "truncated-response" && init?.method === "PATCH" && response.ok) closeResponse?.();
      return response;
    };
    const createCapsule = () =>
      new Capsule({ adapter: cloudRun({ projectId: "proj", location, accessToken, baseUrl, requestTimeoutMs: 750, fetch: fetchFixture }), receipts: true });
    try {
      const capsule = createCapsule();
      await expect(capsule.service.update(spec)).rejects.toMatchObject({
        message: expect.stringContaining("HTTP status 409"),
        cause: { providerError: { category: "validation", retryable: false, status: 409 } }
      });
      expect(reads).toBe(1);
      const failure = await capsule.service.update(spec).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(UnknownOutcomeError);
      expect(failure).toMatchObject({ retrySafe: false });
      if (loss !== "timeout") {
        expect(failure).toMatchObject({
          message: expect.stringContaining("lost its response"),
          cause: { transportCode: expect.stringMatching(/^(UND_ERR_SOCKET|ECONNRESET|UND_ERR_RES_CONTENT_LENGTH_MISMATCH)$/) }
        });
        if (loss === "truncated-response") expect(failure).toHaveProperty("cause.status", 200);
        else expect(failure).not.toHaveProperty("cause.status");
      }
      const observed = await createCapsule().service.update(spec);
      expect(reads).toBe(3);
      expect(requests).toHaveLength(2);
      expect(requests[0]?.etag).toBe('"before"');
      expect(requests[1]).toEqual({
        name,
        etag: '"concurrent"',
        mask: "template.containers",
        forceNewRevision: "false",
        template: {
          containers: [
            {
              ...container,
              env: [existingEnv[0], existingEnv[1], { name: "TOKEN", ...ref("service-token", "4") }, external, { name: "NEW", ...ref("new-token", "2") }]
            }
          ]
        }
      });
      expect(observed).toMatchObject({ id: "api", status: "deploying", metadata: { updateMask: [], service: { template: { volumes } } } });
      expect(JSON.stringify(observed)).not.toContain(sentinel);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    { current: { etag: undefined }, issue: "require a current Service etag" },
    { current: { template: { containers: [{ image }, { image, name: "sidecar" }] } }, issue: "exactly one existing container" },
    { current: { template: { containers: [{ image: "fixture/api:stable" }] } }, issue: "pinned by SHA-256 digest" },
    { current: { template: { containers: [{ image, sourceCode: {} }] } }, issue: "cannot safely round-trip" },
    { current: { template: { containers: [{ image, resources: { limits: { cpu: "1" } } }] } }, issue: "explicit cpuIdle" },
    { current: { template: { containers: [{ image, env: [{ name: "TOKEN", value: sentinel }] }] } }, issue: "cannot replace an inline environment value" },
    { current: { template: { containers: [{ image, env: [{ name: "TOKEN", valueSource: { unsupported: "value" } }] }] } }, issue: "cannot safely round-trip" },
    { current: { reconciling: true }, issue: "reconciling this service" }
  ])("fails before PATCH when the existing service cannot be safely updated ($issue)", async ({ current, issue }) => {
    const fetch = vi.fn(async () => Response.json({ name, etag: "v1", template: { containers: [{ image }] }, ...current }));
    const capsule = new Capsule({ adapter: cloudRun({ projectId: "proj", location, accessToken, fetch }) });
    await expect(capsule.service.update(spec)).rejects.toThrow(issue);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ method: "GET" }));
  });

  it("evaluates the environment allowlist for the entire container before sending it back", async () => {
    const fetch = vi.fn(async () => Response.json({ name, etag: "v1", template: { containers: [{ image, env: [{ name: "INLINE", value: sentinel }] }] } }));
    const capsule = new Capsule({
      adapter: cloudRun({ projectId: "proj", location, accessToken, fetch }),
      policy: { secrets: { allowed: ["TOKEN", "NEW"] } }
    });
    await expect(capsule.service.update(spec)).rejects.toBeInstanceOf(PolicyViolationError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects an empty secret update before reading the service", async () => {
    const fetchFixture = vi.fn<typeof fetch>();
    const capsule = new Capsule({ adapter: cloudRun({ projectId: "proj", location, accessToken, fetch: fetchFixture }) });
    await expect(capsule.service.update({ id: spec.id, providerOptions: { secretEnv: {} } })).rejects.toThrow(
      "requires at least one secret environment reference"
    );
    expect(fetchFixture).not.toHaveBeenCalled();
  });
});
