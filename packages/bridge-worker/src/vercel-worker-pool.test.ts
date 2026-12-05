import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
  const requests: unknown[] = [];
  let sandbox: { name: string; tags: Record<string, string>; timeout: number; persistent: boolean } | undefined;
  let sessionId = "session-owner";
  let time = initial;
  let loseCreate = false;
  let createUnavailable = false;
  let loseDelete = false;
  let visible = true;
  let keepAfterDelete = false;
  let beforeCreate: (() => Promise<void>) | undefined;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    expect(url.origin).toBe("https://api.vercel.com");
    expect(url.searchParams.get("teamId")).toBe("team_example");
    expect(request.headers.get("authorization")).toBe("Bearer fixture-token");
    calls.push(request.method);
    if (request.method === "POST") {
      expect(url.pathname).toBe("/v3/sandboxes");
      const body = await request.json();
      expect(body.projectId).toBe("prj_example");
      expect(body.persistent).toBe(false);
      expect(body.resources).toEqual({ vcpus: 1 });
      requests.push(body);
      await beforeCreate?.();
      if (sandbox) return Response.json({ error: { code: "conflict" } }, { status: 409 });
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
      if (!keepAfterDelete) sandbox = undefined;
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
  const pool = (owner = "fabric-test", token = "fixture-token") =>
    vercelWorkerPool({
      binding: { account: "team_example", project: "prj_example" },
      owner,
      token,
      statePath: join(directory, "pool.sqlite"),
      fetch,
      now: () => time
    });
  return {
    calls,
    requests,
    pool,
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
      if (sandbox) sandbox.tags = {};
    }
  };
}

describe("Vercel worker lease with the real SDK transport", () => {
  it("recovers a lost create reply after reopening the pool and verifies release", async () => {
    const f = fixture();
    f.loseCreate();
    f.setTime(initial + 1_000);
    await expect(f.pool().provision(workerRequest)).rejects.toThrow("create reply lost");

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
