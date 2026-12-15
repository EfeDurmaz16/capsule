import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { adaptiveWorkerPool, type AdaptiveCheckout } from "./adaptive.js";
import { vercelWorkerPool, type VercelWorkerObservation, type VercelWorkerRequest } from "./vercel-worker-pool.js";

const settings = { tenant: "team-a", image: "test/worker:v1", maxWorkers: 3, ttlMs: 1000, windowMs: 100, idleMs: 25 };
const scope = (execution: string) => ({ tenant: settings.tenant, execution });

function ready(checkout: AdaptiveCheckout) {
  if (checkout.status !== "ready") throw new Error("Worker unavailable.");
  return checkout;
}

function fixture(maxWorkers = 3) {
  let at = 100;
  const leases = new Map<string, VercelWorkerObservation>();
  const observe = vi.fn(async (key: string): Promise<VercelWorkerObservation> => leases.get(key) ?? { status: "absent" });
  const reconcile = vi.fn(async ({ sandbox, requestedAtMs, ttlMs }: VercelWorkerRequest): Promise<VercelWorkerObservation> => {
    const id = sandbox.idempotencyKey;
    if (!leases.has(id)) leases.set(id, { status: "observed", id, expiresAtMs: requestedAtMs + ttlMs });
    return leases.get(id)!;
  });
  const release = vi.fn(async (key: string): Promise<VercelWorkerObservation> => {
    leases.delete(key);
    return { status: "absent" };
  });
  const pool = { observe, release, reconcile };
  const controller = adaptiveWorkerPool(pool, { ...settings, maxWorkers, now: () => at });
  return {
    controller,
    pool,
    advance(ms: number) {
      at += ms;
    }
  };
}

describe("adaptive Vercel capacity", () => {
  it("starts at zero, buys only on opt-in and tapers spare count under falling demand", async () => {
    const { controller, pool, advance } = fixture();
    expect(await controller.reconcile({ prewarm: true })).toMatchObject({ total: 0, running: false });
    for (const execution of ["a", "b", "c", "d"]) await ready(await controller.acquire(scope(execution))).release();
    expect(await controller.reconcile()).toMatchObject({ total: 0, targetWarm: 3 });
    expect(pool.reconcile).toHaveBeenCalledTimes(4);
    await Promise.all([controller.reconcile({ prewarm: true }), controller.reconcile({ prewarm: true })]);
    expect(controller.snapshot()).toMatchObject({ warm: 3, prewarmAttempts: 3 });
    expect(pool.reconcile).toHaveBeenCalledTimes(7);
    advance(40);
    expect(await controller.reconcile()).toMatchObject({ warm: 2 });
    advance(30);
    expect(await controller.reconcile()).toMatchObject({ warm: 1 });
    advance(30);
    expect(await controller.reconcile({ prewarm: true })).toMatchObject({ total: 0, drained: 7 });
  });

  it("runs an opt-in loop and serves a warm checkout without a second create", async () => {
    vi.useFakeTimers();
    try {
      const { controller, pool, advance } = fixture(2);
      const a = ready(await controller.acquire(scope("a")));
      controller.start({ intervalMs: 10 });
      await vi.advanceTimersByTimeAsync(20);
      expect(pool.reconcile).toHaveBeenCalledTimes(1);
      controller.stop();
      controller.start({ intervalMs: 10, prewarm: true });
      expect(() => controller.start({ intervalMs: 1 })).toThrow();
      await vi.advanceTimersByTimeAsync(10);
      const b = ready(await controller.acquire(scope("b")));
      expect(b.source).toBe("warm");
      expect(pool.observe).toHaveBeenCalledWith(b.id);
      expect(pool.reconcile).toHaveBeenCalledTimes(2);
      await b.release();
      await vi.advanceTimersByTimeAsync(10);
      expect(controller.snapshot()).toMatchObject({ active: 1, warm: 1, warmHits: 1 });
      advance(100);
      await vi.advanceTimersByTimeAsync(10);
      expect(controller.snapshot()).toMatchObject({ active: 1, warm: 0 });
      await controller.close();
      expect(vi.getTimerCount()).toBe(0);
      await a.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps used state private and disallows concurrent and stale checkouts", async () => {
    const { controller, pool } = fixture(2);
    await expect(controller.acquire({ tenant: "team-b", execution: "a" })).rejects.toThrow("scope");
    await expect(controller.acquire(scope(""))).rejects.toThrow("scope");
    expect(pool.reconcile).not.toHaveBeenCalled();
    const [first, duplicate] = await Promise.all([controller.acquire(scope("a")), controller.acquire(scope("a"))]);
    expect(duplicate.status).toBe("busy");
    const a = ready(first);
    await a.release({ reuse: true });
    await expect(controller.acquire({ tenant: "team-b", execution: "a" })).rejects.toThrow("scope");
    const b = ready(await controller.acquire(scope("b")));
    expect(b.id).not.toBe(a.id);
    const resumed = ready(await controller.acquire(scope("a")));
    expect(resumed).toMatchObject({ id: a.id, source: "reused", expiresAtMs: a.expiresAtMs });
    await a.release();
    expect(await controller.reconcile({ prewarm: true })).toMatchObject({ active: 2, reused: 1, warm: 0 });
    expect(pool.release).not.toHaveBeenCalled();
    await Promise.all([b.release(), resumed.release(), resumed.release()]);
    expect(pool.release).toHaveBeenCalledTimes(2);
  });

  it("never gives a parked worker to another execution even at capacity", async () => {
    const { controller, advance } = fixture(1);
    const a = ready(await controller.acquire(scope("a")));
    await a.release({ reuse: true });
    expect((await controller.acquire(scope("b"))).status).toBe("busy");
    advance(25);
    const b = ready(await controller.acquire(scope("b")));
    expect(b.id).not.toBe(a.id);
    expect(b.source).toBe("cold");
    expect(await controller.close()).toMatchObject({ closed: true, active: 1 });
    await expect(controller.acquire(scope("c"))).rejects.toThrow("closed");
    expect(await b.release({ reuse: true })).toBe("absent");
    expect(await controller.close()).toMatchObject({ total: 0 });
  });

  it("retains ambiguous create and drain slots until observed, with the same key", async () => {
    const { controller, pool } = fixture(1);
    pool.reconcile.mockRejectedValueOnce(new Error("response lost"));
    expect((await controller.acquire(scope("a"))).status).toBe("pending");
    expect((await controller.acquire(scope("b"))).status).toBe("busy");
    const a = ready(await controller.acquire(scope("a")));
    expect(pool.reconcile.mock.calls[0]).toEqual(pool.reconcile.mock.calls[1]);
    pool.release.mockRejectedValueOnce(new Error("lost delete")).mockResolvedValueOnce({ status: "pending", id: a.id, expiresAtMs: a.expiresAtMs });
    expect(await a.release()).toBe("draining");
    expect((await controller.acquire(scope("b"))).status).toBe("busy");
    expect(await controller.close()).toMatchObject({ total: 0, drained: 1, failures: 2 });
    await controller.close();
    expect(pool.release).toHaveBeenCalledTimes(3);
  });

  it("refuses changed sessions and expires parked leases regardless of demand", async () => {
    const { controller, pool, advance } = fixture();
    const a = ready(await controller.acquire(scope("a")));
    await a.release({ reuse: true });
    pool.observe.mockResolvedValueOnce({ status: "observed", id: "changed", expiresAtMs: a.expiresAtMs });
    expect((await controller.acquire(scope("a"))).status).toBe("pending");
    expect(pool.release).toHaveBeenCalledWith(a.id);
    const b = ready(await controller.acquire(scope("b")));
    advance(990);
    await b.release({ reuse: true });
    advance(10);
    expect(await controller.reconcile()).toMatchObject({ total: 0 });
  });

  it("does not overspend after an absent prewarm or on malformed settings", async () => {
    const { controller, pool } = fixture();
    for (const options of [{ idleMs: 0 }, { maxWorkers: 1.5 }, { ttlMs: 2_700_001 }, { image: "" }]) {
      expect(() => adaptiveWorkerPool(pool, { ...settings, ...options })).toThrow();
    }
    await ready(await controller.acquire(scope("a"))).release();
    pool.reconcile.mockResolvedValueOnce({ status: "absent" });
    for (let i = 0; i < 5; i++) await controller.reconcile({ prewarm: true });
    expect(controller.snapshot()).toMatchObject({ total: 0, prewarmAttempts: 1 });
    expect(pool.reconcile).toHaveBeenCalledTimes(2);
  });

  it("never dispatches a deferred create after demand expires, even within idle grace", async () => {
    const { pool } = fixture();
    let at = 100;
    const controller = adaptiveWorkerPool(pool, { ...settings, idleMs: 200, now: () => at });
    await ready(await controller.acquire(scope("a"))).release();
    pool.reconcile.mockResolvedValueOnce({ status: "pending", id: "deferred", expiresAtMs: 1100 });
    expect(await controller.reconcile({ prewarm: true })).toMatchObject({ pending: 1 });
    at += settings.windowMs;
    expect(await controller.reconcile({ prewarm: true })).toMatchObject({ pending: 1, targetWarm: 0 });
    expect(pool.reconcile).toHaveBeenCalledTimes(2);
    at += 100;
    expect(await controller.reconcile()).toMatchObject({ total: 0 });
  });

  it("allows cleanup after clock rollback without granting more access", async () => {
    const { controller, advance } = fixture();
    const a = ready(await controller.acquire(scope("a")));
    advance(-1);
    await expect(controller.acquire(scope("b"))).rejects.toThrow("clock");
    expect(await a.release({ reuse: true })).toBe("absent");
    expect(await controller.close()).toMatchObject({ total: 0 });
  });

  it("round trips through the real durable Vercel worker pool using a local transport", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pool-"));
    try {
      const now = () => 1_750_000_000_000;
      const methods: string[] = [];
      const sandboxes = new Map<string, { name: string; tags: Record<string, string>; timeout: number }>();
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        methods.push(request.method);
        let spec = sandboxes.get(new URL(request.url).pathname.split("/").at(-1)!);
        if (request.method === "POST") {
          const body = (await request.json()) as { name: string; tags: Record<string, string>; timeout: number };
          sandboxes.set(body.name, body);
          spec = body;
        }
        if (!spec) return Response.json({ error: { code: "not_found" } }, { status: 404 });
        if (request.method === "DELETE") sandboxes.delete(spec.name);
        const session = {
          id: "session-" + spec.name,
          status: "running",
          timeout: spec.timeout,
          createdAt: now(),
          updatedAt: now(),
          requestedAt: now(),
          region: "iad1",
          cwd: "/vercel/sandbox",
          memory: 2048,
          vcpus: 1
        };
        return Response.json({
          sandbox: { ...spec, status: "running", currentSessionId: session.id, createdAt: now(), updatedAt: now() },
          session,
          routes: []
        });
      };
      const pool = vercelWorkerPool({
        binding: { account: "team_a", project: "prj_a" },
        token: "fixture-token",
        owner: settings.tenant,
        statePath: join(dir, "state.sqlite"),
        fetch,
        now
      });
      const controller = adaptiveWorkerPool(pool, { ...settings, now });
      const a = ready(await controller.acquire(scope("a")));
      await a.release({ reuse: true });
      await controller.reconcile({ prewarm: true });
      const b = ready(await controller.acquire(scope("b")));
      const again = ready(await controller.acquire(scope("a")));
      expect(again.id).toBe(a.id);
      expect(b.id).not.toBe(a.id);
      expect(b.source).toBe("warm");
      await Promise.all([again.release(), b.release()]);
      expect(await controller.close()).toMatchObject({ total: 0, reused: 1, warmHits: 1, failures: 0 });
      expect(methods.filter((method) => method === "POST")).toHaveLength(2);
      expect(methods.filter((method) => method === "DELETE")).toHaveLength(2);
      expect(sandboxes.size).toBe(0);
      expect((await pool.sweep()).entries).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
