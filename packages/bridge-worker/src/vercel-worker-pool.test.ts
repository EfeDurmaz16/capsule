import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CredentialProvider } from "./credentials.js";
import { adaptiveWorkerPool } from "./adaptive.js";
import { vercelWorkerPool } from "./vercel-worker-pool.js";

const directories: string[] = [];
const initial = 1_750_000_000_000;
const workerRequest = {
  sandbox: { idempotencyKey: "work-1", image: "test/image:v1" },
  requestedAtMs: initial,
  ttlMs: 60_000
};

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "capsule-vercel-pool-"));
  directories.push(directory);
  const calls: string[] = [];
  const authorizations: (string | null)[] = [];
  const requests: unknown[] = [];
  const sandboxes = new Map<string, { name: string; tags: Record<string, string>; timeout: number; persistent: boolean }>();
  const statePath = join(directory, "pool.sqlite");
  let sessionId = "session-owner";
  let time = initial;
  let loseCreate = false;
  let createUnavailable = false;
  let loseDelete = false;
  let visible = true;
  let keepAfterDelete = false;
  let beforeCreate: (() => Promise<void>) | undefined;
  let rejection: { method: "GET" | "POST" | "DELETE"; status: number } | undefined;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    expect(url.origin).toBe("https://api.vercel.com");
    expect(url.searchParams.get("teamId")).toBe("team_example");
    authorizations.push(request.headers.get("authorization"));
    expect(request.redirect).toBe("error");
    expect(request.credentials).toBe("omit");
    calls.push(request.method);
    if (rejection?.method === request.method) {
      const { status } = rejection;
      rejection = undefined;
      return new Response(null, { status });
    }
    let sandbox = sandboxes.get(url.pathname.split("/").at(-1)!);
    if (request.method === "POST") {
      expect(url.pathname).toBe("/v3/sandboxes");
      const body = await request.json();
      expect(body.projectId).toBe("prj_example");
      expect(body.persistent).toBe(false);
      expect(body.resources).toEqual({ vcpus: 1 });
      requests.push(body);
      await beforeCreate?.();
      if (sandboxes.has(body.name)) return Response.json({ error: { code: "conflict" } }, { status: 409 });
      sandboxes.set(body.name, body);
      sandbox = body;
      if (loseCreate) throw new Error("create reply lost");
      if (createUnavailable) return new Response(null, { status: 503 });
    } else {
      expect(url.searchParams.get("projectId")).toBe("prj_example");
      if (request.method === "GET") expect(url.searchParams.get("resume")).toBe("false");
      if (!sandbox || !visible || url.pathname !== `/v2/sandboxes/${sandbox.name}`) {
        return Response.json({ error: { code: "not_found" } }, { status: 404 });
      }
    }
    if (!sandbox) throw new Error("fixture expected a sandbox");
    const metadata = { ...sandbox, createdAt: initial, updatedAt: time, currentSessionId: sessionId, status: "running" };
    if (request.method === "DELETE") {
      expect(url.searchParams.get("deleteOrphanSnapshots")).toBe("true");
      if (!keepAfterDelete) sandboxes.delete(sandbox.name);
      if (loseDelete) throw new Error("delete reply lost");
      return Response.json({ sandbox: metadata });
    }
    return Response.json({
      sandbox: metadata,
      session: {
        id: sessionId,
        memory: 2048,
        vcpus: 1,
        region: "iad1",
        timeout: metadata.timeout,
        status: "running",
        requestedAt: initial,
        createdAt: initial,
        cwd: "/vercel/sandbox",
        updatedAt: time
      },
      routes: []
    });
  };
  const pool = (owner = "fabric-test", token: string | CredentialProvider<string> = "fixture-token", account = "team_example", project = "prj_example") =>
    vercelWorkerPool({
      binding: { account, project },
      owner,
      ...(typeof token === "string" ? { token } : { credentialProvider: token }),
      statePath,
      fetch,
      now: () => time
    });
  return {
    calls,
    authorizations,
    statePath,
    requests,
    pool,
    denyNext(method: "GET" | "POST" | "DELETE", status: number) {
      rejection = { method, status };
    },
    loseCreate() {
      loseCreate = true;
    },
    createUnavailable() {
      createUnavailable = true;
    },
    loseDelete() {
      loseDelete = true;
    },
    setVisible(value: boolean) {
      visible = value;
    },
    setTime(value: number) {
      time = value;
    },
    beforeCreate(callback: () => Promise<void>) {
      beforeCreate = callback;
    },
    keepAfterDelete() {
      keepAfterDelete = true;
    },
    replaceSession() {
      sessionId = "session-other";
    },
    replaceOwnership() {
      for (const sandbox of sandboxes.values()) sandbox.tags = {};
    }
  };
}

describe("Vercel worker lease with the real SDK transport", () => {
  it("recovers a lost create reply after reopening the pool and verifies release", async () => {
    const f = fixture();
    f.loseCreate();
    f.setTime(initial + 1_000);
    await expect(f.pool().provision(workerRequest)).rejects.toThrow("create reply lost");

    expect(f.authorizations).toEqual(["Bearer fixture-token"]);
    f.setVisible(false);
    const pending = await f.pool().reconcile(workerRequest);
    expect(pending).toMatchObject({ status: "pending", expiresAtMs: initial + 60_000 });
    f.setVisible(true);
    expect(await f.pool().provision(workerRequest)).toEqual({ ...pending, status: "observed" });
    expect(f.requests).toEqual([expect.objectContaining({ timeout: 59_000, image: "test/image:v1" })]);
    expect(f.calls.filter((method) => method === "POST")).toHaveLength(1);
    expect(await f.pool().release("work-1")).toEqual({ status: "absent" });
    expect(f.calls.slice(-3)).toEqual(["GET", "DELETE", "GET"]);
  });

  it("observes an accepted create after a 503 instead of letting SDK retry it", async () => {
    const f = fixture();
    f.createUnavailable();
    await expect(f.pool().provision(workerRequest)).rejects.toThrow("HTTP 503");
    expect(await f.pool().observe("work-1")).toMatchObject({ status: "observed" });
    expect(f.calls.filter((method) => method === "POST")).toHaveLength(1);
  });

  it("refuses a credential that would send the request to a different team", async () => {
    const f = fixture();
    const claims = Buffer.from(JSON.stringify({ owner_id: "another_team", project_id: "prj_example", exp: 4_000_000_000 })).toString("base64url");
    await expect(f.pool("fabric-test", `synthetic.${claims}.fixture`).provision(workerRequest)).rejects.toThrow("transport scope changed");
    expect(f.calls).toHaveLength(0);
  });

  it("rejects request changes and prevents another owner from releasing the lease", async () => {
    const f = fixture();
    await f.pool().provision(workerRequest);
    const calls = f.calls.length;
    await expect(f.pool().release("work-2")).rejects.toThrow("No durable");
    await expect(f.pool("different-owner").release("work-1")).rejects.toThrow("No durable");
    await expect(f.pool().provision({ ...workerRequest, ttlMs: 10_000 })).rejects.toThrow("request changed");
    expect(f.calls).toHaveLength(calls);

    f.replaceOwnership();
    await expect(f.pool().release("work-1")).rejects.toThrow("ownership does not match");
    expect(f.calls).not.toContain("DELETE");
  });

  it("rejects a different provider session before deletion", async () => {
    const f = fixture();
    await f.pool().provision(workerRequest);
    f.replaceSession();
    await expect(f.pool().release("work-1")).rejects.toThrow("session changed");
    expect(f.calls).not.toContain("DELETE");
  });

  it("does not admit a late create after drain or report an ambiguous 404 as absent", async () => {
    const f = fixture();
    let notifySent!: () => void;
    const sent = new Promise<void>((resolve) => {
      notifySent = resolve;
    });
    let allowCreate!: () => void;
    f.beforeCreate(
      () =>
        new Promise<void>((resolve) => {
          allowCreate = resolve;
          notifySent();
        })
    );
    const provisioning = f.pool().provision(workerRequest);
    await sent;
    try {
      expect(await f.pool().release("work-1")).toMatchObject({ status: "pending" });
    } finally {
      allowCreate();
    }
    await expect(provisioning).resolves.toMatchObject({ status: "pending" });
    expect(await f.pool().release("work-1")).toEqual({ status: "absent" });
    expect(f.calls.filter((method) => method === "POST")).toHaveLength(1);
  });

  it("drains at the original expiry and reconciles a lost delete reply", async () => {
    const f = fixture();
    await f.pool().provision(workerRequest);
    f.loseDelete();
    f.setTime(initial + workerRequest.ttlMs);
    await expect(f.pool().reconcile(workerRequest)).rejects.toThrow("delete reply lost");
    expect(await f.pool().reconcile(workerRequest)).toEqual({ status: "absent" });
    await expect(f.pool().provision(workerRequest)).rejects.toThrow("expired");
    expect(f.calls.filter((method) => method === "DELETE")).toHaveLength(1);
  });

  it("reconciles a persisted early drain before the lease expires", async () => {
    const f = fixture();
    await f.pool().provision(workerRequest);
    f.loseDelete();
    await expect(f.pool().release("work-1")).rejects.toThrow("delete reply lost");
    expect(await f.pool().reconcile(workerRequest)).toEqual({ status: "absent" });
    expect(f.calls.filter((method) => method === "POST")).toHaveLength(1);
  });

  it("requires a read proving disappearance after accepted deletion", async () => {
    const f = fixture();
    await f.pool().provision(workerRequest);
    f.keepAfterDelete();
    expect(await f.pool().release("work-1")).toMatchObject({ status: "pending" });
  });
});

describe("Vercel worker sweep after a controller restart", () => {
  it("scans locally by account, project and owner, skips unexpired work and retires verified drains", async () => {
    const f = fixture();
    expect(await f.pool().sweep()).toEqual({ entries: [] });
    const observed = await f.pool().provision(workerRequest);
    await f.pool().provision({ ...workerRequest, sandbox: { idempotencyKey: "active" }, ttlMs: 120_000 });
    f.setTime(initial + workerRequest.ttlMs);
    const before = readFileSync(f.statePath);
    const calls = f.calls.length;
    const plan = await f.pool().sweep();
    expect(plan.entries).toEqual([{ ...observed, status: "candidate", reason: "expired" }]);
    expect(readFileSync(f.statePath)).toEqual(before);
    for (const pool of [f.pool("other"), f.pool(undefined, undefined, "other"), f.pool(undefined, undefined, undefined, "other")]) {
      expect(await pool.sweep({ apply: true })).toEqual({ entries: [] });
    }
    expect(f.calls).toHaveLength(calls);
    expect((await f.pool().sweep({ apply: true })).entries).toEqual([{ ...observed, status: "absent", reason: "expired" }]);
    expect(f.calls.slice(calls)).toEqual(["GET", "DELETE", "GET"]);
    expect(await f.pool().sweep({ apply: true })).toEqual({ entries: [] });
    expect(await f.pool().observe("active")).toMatchObject({ status: "observed" });
  });

  it("retires an expired create deferred by account backpressure without any provider request", async () => {
    const f = fixture();
    f.createUnavailable();
    await expect(f.pool().provision(workerRequest)).rejects.toThrow("HTTP 503");
    const deferred = await f.pool().provision({ ...workerRequest, sandbox: { idempotencyKey: "deferred" }, ttlMs: 500 });
    expect(deferred.status).toBe("pending");
    f.setTime(initial + 500);
    expect((await f.pool().sweep({ apply: true })).entries).toEqual([{ ...deferred, status: "absent", reason: "expired" }]);
    expect(await f.pool().sweep()).toEqual({ entries: [] });
    expect(f.calls).toEqual(["POST"]);
  });

  it("retains an ambiguous create across restarts until the owned worker appears", async () => {
    const f = fixture();
    f.loseCreate();
    await expect(f.pool().provision(workerRequest)).rejects.toThrow("create reply lost");
    f.setVisible(false);
    f.setTime(initial + workerRequest.ttlMs);
    expect((await f.pool().sweep({ apply: true })).entries).toMatchObject([{ status: "pending" }]);
    f.setVisible(true);
    expect((await f.pool().sweep({ apply: true })).entries).toMatchObject([{ status: "absent", reason: "draining" }]);
    expect(f.calls).toEqual(["POST", "GET", "GET", "DELETE", "GET"]);
  });

  it("finds an interrupted manual drain without the original key or a second delete", async () => {
    const f = fixture();
    await f.pool().provision(workerRequest);
    f.loseDelete();
    await expect(f.pool().release("work-1")).rejects.toThrow("delete reply lost");
    expect((await f.pool().sweep({ apply: true })).entries).toMatchObject([{ status: "absent", reason: "draining" }]);
    expect(f.calls.filter((call) => call === "DELETE")).toHaveLength(1);
    expect(await f.pool().sweep()).toEqual({ entries: [] });
  });

  it.each(["replaceOwnership", "replaceSession"] as const)("refuses to delete after %s", async (change) => {
    const f = fixture();
    await f.pool().provision(workerRequest);
    f.setTime(initial + workerRequest.ttlMs);
    f[change]();
    expect((await f.pool().sweep({ apply: true })).entries).toMatchObject([{ status: "failed" }]);
    expect(f.calls).not.toContain("DELETE");
    expect((await f.pool().sweep()).entries).toHaveLength(1);
  });

  it("keyset pages can make progress past a failed deletion without skipping the next lease", async () => {
    const f = fixture();
    for (const idempotencyKey of ["a", "b", "c"]) await f.pool().provision({ ...workerRequest, sandbox: { idempotencyKey } });
    f.setTime(initial + workerRequest.ttlMs);
    const plan = await f.pool().sweep();
    f.loseDelete();
    const first = await f.pool().sweep({ apply: true, limit: 1 });
    expect(first.next).toBe(plan.entries[0].id);
    expect(first.entries[0].status).toBe("failed");
    const rest = await f.pool().sweep({ apply: true, after: first.next, limit: 2 });
    expect(rest.next).toBeUndefined();
    expect(rest.entries.map((entry) => entry.id)).toEqual(plan.entries.slice(1).map((entry) => entry.id));
    expect((await f.pool().sweep({ apply: true })).entries.map((entry) => entry.status)).toEqual(["absent", "absent", "absent"]);
    expect(f.calls.filter((call) => call === "DELETE")).toHaveLength(3);
  });

  it("does not infer authority from legacy names and rejects unsafe option values", async () => {
    const f = fixture();
    await f.pool().provision(workerRequest);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(f.statePath);
    try {
      db.exec("DROP TABLE capsule_vercel_sweep_v1");
    } finally {
      db.close();
    }
    f.setTime(initial + workerRequest.ttlMs);
    await expect(f.pool().sweep({ apply: "false" as unknown as boolean })).rejects.toThrow("boolean");
    await expect(f.pool().sweep({ limit: 0 })).rejects.toThrow("limit");
    expect(await f.pool().sweep({ apply: true })).toEqual({ entries: [] });
    expect(f.calls).toEqual(["POST", "GET"]);
    expect(await f.pool().reconcile(workerRequest)).toEqual({ status: "absent" });
  });
});

describe("Vercel worker renewable credentials", () => {
  const tenant = "fabric-test";
  const options = { tenant, image: "test/image:v1", maxWorkers: 1, ttlMs: 60_000, windowMs: 1000, idleMs: 50 };

  it.each([401, 403])("retires only the denied create key and releases its adaptive slot after HTTP %i", async (status) => {
    const f = fixture();
    f.denyNext("POST", status);
    await expect(f.pool().provision(workerRequest)).rejects.toMatchObject({ response: { status } });
    const offline = f.pool(tenant, {
      get: async () => {
        throw new Error("issuer offline");
      }
    });
    const expected = { status: "absent", reason: "never_started" };
    expect(await offline.observe("work-1")).toEqual(expected);
    expect(await offline.reconcile(workerRequest)).toEqual(expected);
    expect(await offline.release("work-1")).toEqual(expected);
    await expect(f.pool().provision(workerRequest)).rejects.toThrow("draining");
    expect((await f.pool().sweep()).entries).toEqual([]);
    expect(f.calls).toEqual(["POST"]);

    f.denyNext("POST", status);
    expect(await f.pool().reconcile({ ...workerRequest, sandbox: { idempotencyKey: "work-2" } })).toEqual(expected);

    const workers = adaptiveWorkerPool(f.pool(tenant, { get: async () => "fixture" }), { ...options, now: () => initial });
    f.denyNext("POST", status);
    expect(await workers.acquire({ tenant, execution: "first" })).toEqual({ status: "pending" });
    expect(workers.snapshot()).toMatchObject({ total: 0 });
    const next = await workers.acquire({ tenant, execution: "second" });
    if (next.status !== "ready") throw new Error("Denied create held capacity.");
    expect(f.calls).toEqual(["POST", "POST", "POST", "POST", "GET"]);
    expect(await next.release()).toBe("absent");
  });

  it("keeps an ambiguous claim through denied observations, a missing read and a denied delete", async () => {
    const f = fixture();
    f.loseCreate();
    await expect(f.pool().reconcile(workerRequest)).rejects.toThrow("create reply lost");
    f.denyNext("GET", 403);
    await expect(f.pool().reconcile(workerRequest)).rejects.toMatchObject({ response: { status: 403 } });
    f.setVisible(false);
    expect(await f.pool().reconcile(workerRequest)).toMatchObject({ status: "pending" });
    f.setVisible(true);
    f.denyNext("DELETE", 401);
    await expect(f.pool().release("work-1")).rejects.toMatchObject({ response: { status: 401 } });
    expect((await f.pool().sweep()).entries).toHaveLength(1);
    expect(await f.pool().release("work-1")).toEqual({ status: "absent" });
    expect(f.calls).toEqual(["POST", "GET", "GET", "GET", "DELETE", "GET", "DELETE", "GET"]);
  });

  it("does not clear a claim on an error with a status field or a denied first read", async () => {
    const lost = fixture();
    lost.beforeCreate(async () => {
      throw Object.assign(new Error("transport failed"), { response: { status: 401 } });
    });
    await expect(lost.pool().reconcile(workerRequest)).rejects.toThrow("transport failed");
    expect(await lost.pool().reconcile(workerRequest)).toMatchObject({ status: "pending" });
    expect(lost.calls).toEqual(["POST", "GET"]);

    const accepted = fixture();
    accepted.denyNext("GET", 403);
    await expect(accepted.pool().reconcile(workerRequest)).rejects.toMatchObject({ response: { status: 403 } });
    expect(await accepted.pool().reconcile(workerRequest)).toMatchObject({ status: "observed" });
    expect(accepted.calls).toEqual(["POST", "GET", "GET"]);
  });

  it("reclaims the only adaptive slot after a failed first exchange with no lease", async () => {
    const f = fixture();
    let time = initial;
    let attempt = 0;
    const pool = f.pool(tenant, { get: async () => (++attempt === 1 ? "" : "bearer") });
    const workers = adaptiveWorkerPool(pool, { ...options, now: () => time });
    expect(await workers.acquire({ tenant, execution: "first" })).toEqual({ status: "pending" });
    expect(f.calls).toEqual([]);
    time += options.idleMs;
    f.setTime(time);
    expect(await workers.reconcile()).toMatchObject({ total: 0, failures: 1 });
    const lease = await workers.acquire({ tenant, execution: "second" });
    if (lease.status !== "ready") throw new Error("Failed to reclaim the unadmitted slot.");
    expect(await lease.release()).toBe("absent");
    expect(await workers.close()).toMatchObject({ total: 0 });
    expect(f.calls).toEqual(["POST", "GET", "GET", "DELETE", "GET"]);
  });

  it("never holds a slot when the first exchange outlives its admission window", async () => {
    const f = fixture();
    let time = initial;
    const pool = f.pool(tenant, {
      async get() {
        time = initial + options.ttlMs;
        f.setTime(time);
        return "bearer";
      }
    });
    const workers = adaptiveWorkerPool(pool, { ...options, now: () => time });
    expect(await workers.acquire({ tenant, execution: "first" })).toEqual({ status: "pending" });
    expect(f.calls).toEqual([]);
    expect(await workers.close()).toMatchObject({ total: 0, failures: 1 });
  });

  it("retains an ambiguous adaptive submission through failed credential renewal", async () => {
    const f = fixture();
    f.loseCreate();
    let attempt = 0;
    const pool = f.pool(tenant, { get: async () => (++attempt === 2 ? "" : "bearer") });
    const workers = adaptiveWorkerPool(pool, { ...options, now: () => initial });
    const first = { tenant, execution: "first" };
    expect(await workers.acquire(first)).toEqual({ status: "pending" });
    expect(await workers.acquire(first)).toEqual({ status: "pending" });
    expect(await workers.acquire({ tenant, execution: "second" })).toEqual({ status: "busy" });
    expect(f.calls).toEqual(["POST"]);
    const lease = await workers.acquire(first);
    if (lease.status !== "ready") throw new Error("Failed to recover the original lease.");
    expect(await lease.release()).toBe("absent");
    expect(await workers.close()).toMatchObject({ total: 0, failures: 2 });
    expect(f.calls).toEqual(["POST", "GET", "GET", "DELETE", "GET"]);
  });

  it("refreshes even between ownership check and delete, and never persists a bearer", async () => {
    const f = fixture();
    let next = 0;
    const pool = f.pool(undefined, { get: async () => `lease-secret-${++next}` });
    await pool.provision(workerRequest);
    await pool.observe("work-1");
    await pool.reconcile(workerRequest);
    f.setTime(initial + workerRequest.ttlMs);
    await pool.sweep();
    expect(next).toBe(4);
    expect((await pool.sweep({ apply: true })).entries).toMatchObject([{ status: "absent" }]);
    expect(f.calls).toEqual(["POST", "GET", "GET", "GET", "GET", "DELETE", "GET"]);
    expect(f.authorizations).toEqual(f.calls.map((_, i) => `Bearer lease-secret-${i + 1}`));
    expect(readFileSync(f.statePath).includes("lease-secret")).toBe(false);
    expect(JSON.stringify(f.requests)).not.toContain("lease-secret");
  });

  it("keeps preflight failure retryable, fails closed on renewal during drain and recovers by sweep", async () => {
    const f = fixture();
    let attempt = 0;
    const pool = f.pool(undefined, {
      async get() {
        if ([1, 5].includes(++attempt)) throw new Error("leaked-issuer-secret");
        return "good-bearer";
      }
    });
    await expect(pool.provision(workerRequest)).rejects.toThrow(/^Vercel credential unavailable\.$/);
    expect(f.calls).toEqual([]);
    await expect(pool.provision(workerRequest)).resolves.toMatchObject({ status: "observed" });
    await expect(pool.release("work-1")).rejects.toThrow(/^Vercel credential unavailable\.$/);
    expect(f.calls).toEqual(["POST", "GET", "GET"]);
    expect((await pool.sweep({ apply: true })).entries).toMatchObject([{ status: "absent" }]);
    expect(f.calls).toEqual(["POST", "GET", "GET", "GET", "DELETE", "GET"]);
  });

  it("does not replay creation when the first observation cannot renew", async () => {
    const f = fixture();
    let attempt = 0;
    const pool = f.pool(undefined, { get: async () => (++attempt === 2 ? "" : "bearer") });
    await expect(pool.provision(workerRequest)).rejects.toThrow("credential unavailable");
    await expect(pool.reconcile(workerRequest)).resolves.toMatchObject({ status: "observed" });
    expect(f.calls).toEqual(["POST", "GET"]);
  });
});
