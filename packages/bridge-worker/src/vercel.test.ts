import { chmodSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APIError, Sandbox } from "@vercel/sandbox";
import { describe, expect, it, vi } from "vitest";
import { createVercelOidcProvider } from "./credentials.js";
import { buildDriver } from "./stdio.js";
import { vercelConnector, vercelDriver, type VercelDriverOptions } from "./vercel.js";

const binding = { account: "team_test", project: "prj_test" };

describe("Vercel bridge driver", () => {
  it("finds an operation in its configured project without resuming the sandbox", async () => {
    const get = vi.fn();
    const driver = vercelDriver({ binding, token: "test-credential", sdk: { get, create: vi.fn() } });
    const name = driver.resourceName("operation-a", "key-a");
    expect(driver.resourceName("operation-a", "different-key")).not.toBe(name);
    expect(driver.resourceName("operation-b", "key-a")).toBe(name);
    get.mockResolvedValue({ name, status: "stopped", tags: { "fabric.operation": "operation-a", "fabric.job": "job-a" } });

    expect(await driver.findCreated("operation-a", "key-a")).toBe(name);
    expect(await driver.read(name)).toEqual({ exists: true, status: "stopped", owner: { operation: "operation-a", job: "job-a" } });
    expect(get).toHaveBeenCalledWith({
      name,
      resume: false,
      teamId: binding.account,
      projectId: binding.project,
      token: "test-credential",
      fetch: expect.any(Function)
    });

    get.mockResolvedValue({ name, tags: { "fabric.operation": "other-operation" } });
    await expect(driver.findCreated("operation-a", "key-a")).rejects.toThrow("sandbox name collision");
  });

  it("treats a 404 as absent and propagates authorization failures", async () => {
    const get = vi.fn();
    const driver = vercelDriver({ binding, token: "test-credential", sdk: { get, create: vi.fn() } });
    get.mockRejectedValue(new APIError(new Response(null, { status: 404 })));
    await expect(driver.read("missing")).resolves.toEqual({ exists: false });
    await expect(driver.findCreated("operation", "key")).resolves.toBeUndefined();
    get.mockRejectedValue(new APIError(new Response(null, { status: 403 })));
    await expect(driver.read("forbidden")).rejects.toBeInstanceOf(APIError);
  });
});

describe("Vercel bridge credentials", () => {
  it.each([401, 403])("evicts the rejected bearer after HTTP %i without replaying or evicting a newer value", async (status) => {
    let exchanges = 0;
    const credentialProvider = createVercelOidcProvider({
      teamId: binding.account,
      subjectToken: async () => "test.subject.jwt",
      fetch: async () => Response.json({ access_token: "token-" + ++exchanges })
    });
    const calls: (string | null)[] = [];
    let finish!: (response: Response) => void;
    const late = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const connect = vercelConnector({
      binding,
      credentialProvider,
      fetch: async (_, init) => {
        calls.push(new Headers(init?.headers).get("authorization"));
        if (calls.length === 1) return late;
        return new Response(null, { status: calls.length === 2 ? status : 404 });
      }
    });
    const url = "https://api.vercel.com/v2/sandboxes/demo?teamId=team_test&projectId=prj_test";
    const pending = (await connect()).fetch(url);
    const concurrent = await connect();
    expect((await concurrent.fetch(url)).status).toBe(status);
    expect(exchanges).toBe(1);
    const next = await connect();
    expect((await next.fetch(url)).status).toBe(404);
    finish(new Response(null, { status }));
    await pending;
    expect((await next.fetch(url)).status).toBe(404);
    expect(calls).toEqual(["Bearer token-1", "Bearer token-1", "Bearer token-2", "Bearer token-2"]);
    expect(exchanges).toBe(2);
  });

  it("refuses ambiguous configuration, changed JWT scope and authorization echoes", async () => {
    const fetch = vi.fn(async () => Response.json({ error: { message: "secret-from-server" } }, { status: 403, headers: { "x-echo": "secret-from-server" } }));
    const claims = Buffer.from(JSON.stringify({ owner_id: binding.account, project_id: "prj_other" })).toString("base64url");
    let token = `synthetic.${claims}.sig`;
    const options = { binding, fetch, credentialProvider: { get: async () => token } };
    expect(() => vercelDriver({ ...options, token: "ambiguous" } as unknown as VercelDriverOptions)).toThrow("one credential source");
    const driver = vercelDriver(options);
    await expect(driver.read("sandbox")).rejects.toThrow("scope changed");
    expect(fetch).not.toHaveBeenCalled();
    token = "secret-from-server";
    await expect(driver.read("sandbox")).rejects.toMatchObject({ response: { status: 403 }, text: "", message: "Status code 403 is not ok" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("selects the issuer file exclusively and rereads it after expiration in a long-lived stdio worker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capsule-stdio-"));
    const configPath = join(dir, "config.json");
    const path = join(dir, "subject");
    const subjects: string[] = [];
    const auth: (string | null)[] = [];
    let time = 1_750_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => time);
    try {
      writeFileSync(configPath, JSON.stringify({ binding }));
      vi.stubEnv("VERCEL_TOKEN", "ambient-token");
      vi.stubEnv("VERCEL_OIDC_TOKEN", "ambient-oidc-token");
      vi.stubEnv("CAPSULE_VERCEL_OIDC_POLICY_ID", "policy_test");
      vi.stubEnv("CAPSULE_VERCEL_OIDC_TOKEN_FILE", undefined);
      const make = () => buildDriver({ profile: "vercel", configPath });
      expect(make).toThrow("invalid Vercel OIDC");
      vi.stubEnv("CAPSULE_VERCEL_OIDC_TOKEN_FILE", "relative");
      expect(make).toThrow("invalid Vercel OIDC");
      vi.stubEnv("CAPSULE_VERCEL_OIDC_TOKEN_FILE", path);
      vi.stubEnv("CAPSULE_VERCEL_OIDC_POLICY_ID", "");
      expect(make).toThrow("invalid Vercel OIDC");
      vi.stubEnv("CAPSULE_VERCEL_OIDC_POLICY_ID", "policy_test");
      const transport: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        if (request.url === "https://api.vercel.com/login/oauth/token") {
          const params = new URLSearchParams(await request.text());
          expect(params.get("policy_id")).toBe("policy_test");
          subjects.push(params.get("subject_token")!);
          return Response.json({ access_token: `exchanged-${subjects.length}`, expires_in: 60 });
        }
        auth.push(request.headers.get("authorization"));
        return new Response(null, { status: 404 });
      };
      vi.stubGlobal("fetch", transport);
      const { driver } = make();
      await expect(driver.read("demo")).rejects.toThrow(/^Vercel credential unavailable\.$/);
      const replacement = join(dir, "replacement");
      writeFileSync(replacement, "first.payload.sig\n", { mode: 0o600 });
      symlinkSync(replacement, path);
      await expect(driver.read("demo")).rejects.toThrow(/^Vercel credential unavailable\.$/);
      renameSync(replacement, path);
      chmodSync(path, 0o644);
      await expect(driver.read("demo")).rejects.toThrow(/^Vercel credential unavailable\.$/);
      chmodSync(path, 0o600);
      writeFileSync(path, "a".repeat(65536) + ".b.c");
      await expect(driver.read("demo")).rejects.toThrow(/^Vercel credential unavailable\.$/);
      writeFileSync(path, "");
      await expect(driver.read("demo")).rejects.toThrow(/^Vercel credential unavailable\.$/);
      expect(subjects).toEqual([]);
      writeFileSync(path, "first.payload.sig\n");
      expect(await driver.read("demo")).toEqual({ exists: false });
      writeFileSync(replacement, "second.payload.sig", { mode: 0o600 });
      renameSync(replacement, path);
      time += 31_000;
      expect(await driver.findCreated("op", "key")).toBeUndefined();
      expect(subjects).toEqual(["first.payload.sig", "second.payload.sig"]);
      expect(auth).toEqual(["Bearer exchanged-1", "Bearer exchanged-2"]);
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function runningSandbox() {
  return Response.json({
    sandbox: { name: "demo", persistent: false, createdAt: 1, updatedAt: 1, currentSessionId: "session", status: "running" },
    session: {
      id: "session",
      memory: 2048,
      vcpus: 1,
      region: "iad1",
      timeout: 60000,
      status: "running",
      requestedAt: 1,
      createdAt: 1,
      cwd: "/workspace",
      updatedAt: 1
    },
    routes: []
  });
}

describe("Vercel connector for SDK handles", () => {
  describe.each(["static", "renewable"])("%s credentials", (mode) => {
    it.each([503, 429, "lost reply"] as const)("dispatches a detached command only once after %s", async (failure) => {
      const calls: string[] = [];
      const auth = mode === "static" ? { token: "fixture-token" } : { credentialProvider: { get: async () => "fixture-token" } };
      const connect = vercelConnector({
        binding,
        ...auth,
        fetch: async (input, init) => {
          const request = new Request(input, init);
          calls.push(request.method + " " + new URL(request.url).pathname);
          if (request.method === "GET") return runningSandbox();
          if (failure === "lost reply") throw new Error("fixture-token");
          return new Response("fixture-token", { status: failure });
        }
      });
      const sandbox = await Sandbox.get({ ...(await connect()), name: "demo", resume: false });
      const start = sandbox.currentSession().runCommand({ cmd: "true", detached: true });
      const error = await start.catch((cause: unknown) => cause);
      expect(calls).toEqual(["GET /v2/sandboxes/demo", "POST /v2/sandboxes/sessions/session/cmd"]);
      expect(error).toMatchObject({ name: "AbortError", message: "Vercel command start outcome unknown." });
    });
  });

  it("rotates a bearer on a session-scoped SDK request without reattaching or serializing credentials", async () => {
    let bearer = "sdk-secret-1";
    const calls: [string, string | null][] = [];
    const connect = vercelConnector({
      binding,
      credentialProvider: { get: async () => bearer },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        calls.push([path, request.headers.get("Authorization")]);
        if (path.endsWith("/fs/read")) return new Response(Buffer.from("ok"), { headers: { "content-type": "application/octet-stream" } });
        return runningSandbox();
      }
    });
    const connection = await connect();
    expect(JSON.stringify(connection)).not.toContain("sdk-secret");
    const sandbox = await Sandbox.get({ ...connection, name: "demo", resume: false });
    bearer = "sdk-secret-2";
    expect((await sandbox.readFileToBuffer({ path: "a" }))?.toString()).toBe("ok");
    bearer = "";
    await expect(sandbox.delete()).rejects.toThrow("credential unavailable");
    expect(calls).toEqual([
      ["/v2/sandboxes/demo", "Bearer sdk-secret-1"],
      ["/v2/sandboxes/sessions/session/fs/read", "Bearer sdk-secret-2"]
    ]);
  });

  it("does not send credentials to an unrelated origin, endpoint, team or project", async () => {
    const transport = vi.fn();
    const { fetch } = await vercelConnector({ binding, credentialProvider: { get: async () => "scoped-secret" }, fetch: transport })();
    const query = "?teamId=team_test&projectId=prj_test";
    for (const url of [
      "https://outside.example/v2/sandboxes/demo" + query,
      "https://api.vercel.com/v1/projects/demo" + query,
      "https://api.vercel.com/v2/sandboxes/demo" + query + "&teamId=team_other",
      "https://api.vercel.com/v2/sandboxes/demo" + query + "&projectId=prj_other"
    ])
      await expect(fetch(url)).rejects.toThrow("scope changed");
    expect(transport).not.toHaveBeenCalled();
  });
});
