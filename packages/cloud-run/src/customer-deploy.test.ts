import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test, vi } from "vitest";
import { Capsule } from "@capsule-sdk/core";
import { cloudRun } from "./index.js";
import { deployCustomerCloudRun, type CustomerDeployGrant } from "./customer-deploy.js";

const now = Date.parse("2026-11-30T12:00:00Z");
const image = `us-central1-docker.pkg.dev/project/repo/api@sha256:${"a".repeat(64)}`;
const grant: CustomerDeployGrant = {
  id: "grant-a",
  tenantId: "tenant-a",
  subject: "user-a",
  operation: "service.deploy",
  expiresAtMs: now + 60_000,
  projectNumber: "101",
  location: "us-central1",
  serviceId: "api",
  serviceAccountUniqueId: "401",
  image
};
const request = (tenantId = grant.tenantId) =>
  new Request("https://caller.example", { headers: { "x-fixture-tenant": tenantId, "x-fixture-subject": grant.subject } });
const input = { grantId: grant.id, serviceId: grant.serviceId };

function fixture(binding: Partial<Omit<CustomerDeployGrant, "operation">> & { operation?: string } = {}) {
  return {
    authenticate: vi.fn(async (req: Request) => {
      const tenantId = req.headers.get("x-fixture-tenant");
      const subject = req.headers.get("x-fixture-subject");
      if (tenantId && subject) return { tenantId, subject };
    }),
    claimGrant: vi.fn(async () => ({ ...grant, ...binding }) as CustomerDeployGrant),
    getBrokerAuthorization: vi.fn(async () => "Bearer broker-sentinel"),
    now: () => now,
    fetch: vi.fn<typeof fetch>()
  };
}

test.each([
  { id: "different-grant" },
  { tenantId: "other-tenant" },
  { subject: "other-user" },
  { operation: "service.delete" },
  { expiresAtMs: now },
  { expiresAtMs: Number.NaN },
  { projectNumber: "projects/other" },
  { location: "../alternate" },
  { serviceId: "another-service" },
  { serviceAccountUniqueId: "service@example.com" },
  { image: "registry.example/api:latest" }
])("rejects an invalid or mismatched grant before issuing any token: %j", async (binding) => {
  const deps = fixture(binding);
  expect(await deployCustomerCloudRun(request(), input, deps)).toEqual({ status: "rejected" });
  expect(deps.getBrokerAuthorization).not.toHaveBeenCalled();
  expect(deps.fetch).not.toHaveBeenCalled();
});

test("requires an authenticated backend subject and an available one-use grant", async () => {
  const deps = fixture();
  expect(await deployCustomerCloudRun(new Request("https://caller.example"), input, deps)).toEqual({ status: "rejected" });
  expect(deps.claimGrant).not.toHaveBeenCalled();
  const noGrant = { ...deps, claimGrant: async () => undefined };
  expect(await deployCustomerCloudRun(request(), input, noGrant)).toEqual({ status: "rejected" });
  expect(deps.fetch).not.toHaveBeenCalled();
});

const freshLease = () => Response.json({ accessToken: "leased-sentinel", expireTime: new Date(now + 600_000).toISOString() });

test.each([
  () => Response.json({ error: "broker-sentinel" }, { status: 403 }),
  () => new Response("not JSON"),
  () => Response.json({ accessToken: "raw\r\nforged-header", expireTime: new Date(now + 600_000).toISOString() }),
  () => Response.json({ accessToken: "lease", expireTime: new Date(now).toISOString() }),
  () => Response.json({ accessToken: "lease", expireTime: new Date(now + 3_600_000).toISOString() })
])("rejects invalid IAM credentials without dispatch", async (response) => {
  const deps = fixture();
  deps.fetch.mockResolvedValueOnce(response());
  expect(await deployCustomerCloudRun(request(), input, deps)).toEqual({ status: "rejected" });
  expect(deps.fetch).toHaveBeenCalledTimes(1);
});

test("checks expiration at dispatch after a successful mint", async () => {
  const deps = fixture();
  let time = now;
  deps.now = () => time;
  deps.fetch.mockImplementationOnce(async () => {
    time = grant.expiresAtMs;
    return freshLease();
  });
  expect(await deployCustomerCloudRun(request(), input, deps)).toEqual({ status: "rejected" });
  expect(deps.fetch).toHaveBeenCalledTimes(1);
});

test.each([
  ...[400, 401, 403, 404, 409, 412].map((code) => ({
    result: () => Response.json({ error: { message: "leased-sentinel" } }, { status: code }),
    status: "rejected"
  })),
  ...[429, 503].map((code) => ({
    result: () => Response.json({ error: { message: "leased-sentinel" } }, { status: code }),
    status: "unknown"
  })),
  {
    result: () => {
      throw new Error("leased-sentinel");
    },
    status: "unknown"
  },
  { result: () => Response.json({ name: "projects/102/locations/us-central1/operations/outside" }), status: "unknown" },
  { result: () => Response.json({ name: "projects/101/locations/us-central1/operations/complete", done: true }), status: "completed" }
])("projects provider results as $status without fallback or retry", async ({ result, status }) => {
  const deps = fixture();
  deps.fetch.mockResolvedValueOnce(freshLease()).mockImplementationOnce(async () => result());
  expect(await deployCustomerCloudRun(request(), input, deps)).toEqual({ status });
  expect(deps.fetch).toHaveBeenCalledTimes(2);
  expect(deps.getBrokerAuthorization).toHaveBeenCalledTimes(1);
  expect(deps.fetch.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);
});

test("isolates two simultaneous tenant deployments and rejects grant reuse", async () => {
  const tenantB = { ...grant, id: "grant-b", tenantId: "tenant-b", projectNumber: "102", serviceAccountUniqueId: "402" };
  const remaining = new Map([grant, tenantB].map((binding) => [binding.id, binding]));
  const captures: Array<{ path: string; method: string | undefined; authorization: string | undefined; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    req.setEncoding("utf8");
    let text = "";
    for await (const chunk of req) text += String(chunk);
    const path = req.url ?? "";
    captures.push({ path, method: req.method, authorization: req.headers.authorization, body: JSON.parse(text) as unknown });
    res.writeHead(200, { "content-type": "application/json" });
    const account = /serviceAccounts\/(\d+)/.exec(path)?.[1];
    const parent = /\/v2\/(projects\/\d+\/locations\/us-central1)\/services/.exec(path)?.[1];
    res.end(
      JSON.stringify(
        account
          ? { accessToken: `token-${account}`, expireTime: new Date(now + 600_000).toISOString() }
          : { name: `${parent}/operations/synthetic`, done: false }
      )
    );
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const endpoints = new Set<string>();
    const deps = {
      ...fixture(),
      claimGrant: async ({ tenantId, subject, grantId, serviceId }: { tenantId: string; subject: string; grantId: string; serviceId: string }) => {
        const binding = remaining.get(grantId);
        if (binding?.tenantId !== tenantId || binding.subject !== subject || binding.serviceId !== serviceId) return;
        remaining.delete(grantId);
        return binding;
      },
      fetch: (async (value, init) => {
        const url = new URL(String(value));
        endpoints.add(url.origin);
        expect(init?.redirect).toBe("error");
        return fetch(`http://127.0.0.1:${address.port}${url.pathname}${url.search}`, init);
      }) satisfies typeof fetch
    };
    const results = await Promise.all([
      deployCustomerCloudRun(request(), input, deps),
      deployCustomerCloudRun(request(tenantB.tenantId), { ...input, grantId: tenantB.id }, deps),
      deployCustomerCloudRun(request(), { ...input, grantId: tenantB.id }, deps),
      deployCustomerCloudRun(request(), input, deps)
    ]);
    expect(results).toEqual([{ status: "accepted" }, { status: "accepted" }, { status: "rejected" }, { status: "rejected" }]);
    expect(endpoints).toEqual(new Set(["https://iamcredentials.googleapis.com", "https://run.googleapis.com"]));
    expect(captures).toHaveLength(4);
    for (const binding of [grant, tenantB]) {
      expect(captures).toContainEqual({
        path: `/v1/projects/-/serviceAccounts/${binding.serviceAccountUniqueId}:generateAccessToken`,
        method: "POST",
        authorization: "Bearer broker-sentinel",
        body: { scope: ["https://www.googleapis.com/auth/cloud-platform"], lifetime: "600s" }
      });
      expect(captures).toContainEqual({
        path: `/v2/projects/${binding.projectNumber}/locations/${binding.location}/services?serviceId=api`,
        method: "POST",
        authorization: `Bearer token-${binding.serviceAccountUniqueId}`,
        body: { template: { scaling: {}, containers: [{ image, env: [] }] } }
      });
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test("the ordinary Capsule deploy still accepts its existing settings", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ name: "projects/regular/locations/us-central1/operations/1" }));
  const capsule = new Capsule({ adapter: cloudRun({ projectId: "regular", location: "us-central1", waitForOperations: false, accessToken: "fake", fetch }) });
  await expect(capsule.service.deploy({ name: "api", image: "registry.example/api:latest" })).resolves.toMatchObject({ status: "deploying" });
  expect(fetch).toHaveBeenCalledTimes(1);
});
