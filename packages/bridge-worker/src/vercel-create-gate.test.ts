import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { vercelWorkerPool } from "./vercel-worker-pool.js";

const initial = 1_750_000_000_000;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function request(key: string) {
  return { sandbox: { idempotencyKey: key }, requestedAtMs: initial, ttlMs: 60_000 };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "capsule-gate-"));
  dirs.push(dir);
  const calls: string[] = [];
  let now = initial;
  const pool = (onPost: () => Promise<Response>, account = "team_a", project = "prj_a") =>
    vercelWorkerPool({
      binding: { account, project },
      token: "fixture",
      owner: "test",
      statePath: join(dir, "pool.sqlite"),
      now: () => now,
      fetch: async (_input, init) => {
        calls.push(init?.method ?? "GET");
        if (init?.method === "POST") return onPost();
        return Response.json({ error: { code: "not_found" } }, { status: 404 });
      }
    });
  return {
    pool,
    statePath: join(dir, "pool.sqlite"),
    calls,
    advance: (delta: number) => {
      now += delta;
    }
  };
}

describe("Vercel create admission with the real SDK", () => {
  it.each(["10", new Date(initial + 10_000).toUTCString()])("persists Retry-After %s across project and pool restarts", async (header) => {
    const f = fixture();
    const limited = async () => new Response(null, { status: 429, headers: { "Retry-After": header } });
    await expect(f.pool(limited).provision(request("first"))).rejects.toThrow("HTTP 429");
    const second = f.pool(limited, "team_a", "prj_b");
    const burst = await Promise.all(Array.from({ length: 100 }, (_, i) => second.reconcile(request(String(i)))));
    expect(burst.every((item) => item.status === "pending")).toBe(true);
    f.advance(9999);
    expect(await second.provision(request("0"))).toMatchObject({ status: "pending" });
    expect(f.calls).toEqual(["POST"]);
    await expect(f.pool(limited, "team_b").provision(request("another"))).rejects.toThrow("HTTP 429");
    expect(await second.release("1")).toEqual({ status: "absent", reason: "never_started" });
    expect(await f.pool(limited).reconcile(request("first"))).toMatchObject({ status: "pending" });
    expect(f.calls).toEqual(["POST", "POST", "GET"]);
    f.advance(1);
    await expect(second.reconcile(request("0"))).rejects.toThrow("HTTP 429");
    expect(f.calls.filter((c) => c === "POST")).toHaveLength(3);
  });

  it("does not let a deferred lease outlive its original deadline", async () => {
    const f = fixture();
    const limited = async () => new Response(null, { status: 503, headers: { "Retry-After": "90" } });
    await expect(f.pool(limited).provision(request("first"))).rejects.toThrow("HTTP 503");
    expect(await f.pool(limited).provision(request("deferred"))).toMatchObject({ status: "pending" });
    f.advance(60_000);
    expect(await f.pool(limited).reconcile(request("deferred"))).toEqual({ status: "absent", reason: "never_started" });
    expect(f.calls).toEqual(["POST"]);
  });

  it("recovers permits left behind by another process after the deadline and grace period", async () => {
    const f = fixture();
    // Simulate a committed reservation followed by process exit without cleanup.
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
      import { DatabaseSync } from "node:sqlite";
      import { reserveCreate } from "./vercel-create-gate.ts";
      const db = new DatabaseSync(process.argv[1]);
      db.exec("BEGIN IMMEDIATE");
      for (let i = 0; i < 4; i++) {
        if (!reserveCreate(db, "team_a", String(i), ${initial})) throw new Error("expected a permit");
      }
      db.exec("COMMIT");
      db.close();
    `,
        f.statePath
      ],
      { cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8" }
    );
    expect(child.status, child.stderr).toBe(0);
    const lost = async () => {
      throw new Error("lost");
    };
    f.advance(34_999);
    expect(await f.pool(lost).provision(request("blocked"))).toMatchObject({ status: "pending" });
    expect(f.calls).toEqual([]);
    f.advance(1);
    await expect(f.pool(lost).reconcile(request("blocked"))).rejects.toThrow("lost");
    expect(f.calls).toEqual(["POST"]);
  });

  it("bounds simultaneous creates while a drain can still observe an in-flight lease", async () => {
    const f = fixture();
    let resume!: () => void;
    const barrier = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const stalled = async () => {
      await barrier;
      throw new Error("lost");
    };
    const pending = Array.from({ length: 4 }, (_, i) => f.pool(stalled).provision(request(String(i))));
    const settled = Promise.allSettled(pending);
    try {
      await expect.poll(() => f.calls.length).toBe(4);
      expect(await f.pool(stalled).provision(request("blocked"))).toMatchObject({ status: "pending" });
      expect(await f.pool(stalled).release("0")).toMatchObject({ status: "pending" });
      expect(f.calls).toEqual(["POST", "POST", "POST", "POST", "GET"]);
    } finally {
      resume();
      await settled;
    }
    await expect(f.pool(stalled).reconcile(request("blocked"))).rejects.toThrow("lost");
    expect(f.calls.filter((c) => c === "POST")).toHaveLength(5);
  });
});
