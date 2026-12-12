import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test, vi, type TestContext } from "vitest";
import { dockerWarmPool } from "./warm-pool.js";

function fixture({ onTestFinished }: TestContext, capacity = 1) {
  const dir = mkdtempSync(join(tmpdir(), "capsule-warm-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const image = "local@sha256:" + "b".repeat(64);
  const options = { sandboxStatePath: join(dir, "pool.db"), engineId: "engine", tenant: "one", image, capacity, ttlMs: 60_000 };
  const containers = new Map<string, { owner: string; name: string; running: boolean }>();
  const fault = { pids: 16, volume: false, blocked: false, loseStart: false, failRemove: false, beforeInfo: async () => {} };
  const calls: string[] = [];
  let creates = 0;
  const runner = async (args: string[]) => {
    calls.push(args[0]!);
    let stdout = "";
    switch (args[0]) {
      case "image":
        expect(args.at(-1)).toBe(image);
        stdout = "sha256:" + "a".repeat(64) + (fault.volume ? " 1" : " 0");
        break;
      case "info":
        await fault.beforeInfo();
        stdout = fault.blocked ? "other" : "engine";
        break;
      case "create": {
        expect(args).toContain("never");
        expect(args).toContain("none");
        expect(args).toContain(image);
        const owner = args.find((arg) => arg.startsWith("capsule_sandbox_owner="))!.split("=")[1]!;
        const name = args[args.indexOf("--name") + 1]!;
        stdout = (++creates).toString(16).padStart(64, "0");
        containers.set(stdout, { owner, name, running: false });
        break;
      }
      case "start":
        containers.get(args[1]!)!.running = true;
        if (fault.loseStart) return { exitCode: 1, timedOut: true, stdout, stderr: "timeout" };
        break;
      case "ps":
        stdout = [...containers]
          .filter(([, c]) => args.includes("label=capsule_sandbox_owner=" + c.owner))
          .map(([id]) => id)
          .join("\n");
        break;
      case "exec":
        stdout = "25000 100000\n67108864\n" + fault.pids;
        break;
      case "inspect": {
        const id = args.at(-1)!;
        if (args.some((arg) => arg.startsWith("{{.Id}} {{.HostConfig.NanoCpus}}"))) {
          stdout = id + " 250000000 67108864 16 private";
          break;
        }
        const c = containers.get(id)!;
        stdout = args.includes("{{.Created}}")
          ? "2026-01-01"
          : JSON.stringify([id, "/" + c.name, image, c.running ? "running" : "exited", "2026-01-01", c.owner]);
        if (args.some((arg) => arg.includes("NanoCpus"))) stdout += "\n" + id + " 250000000 67108864 16 private";
        break;
      }
      case "rm":
        if (fault.failRemove) return { exitCode: 1, stdout, stderr: "failed" };
        containers.delete(args.at(-1)!);
        break;
      default:
        throw new Error("Unexpected command " + args[0]);
    }
    return { stdout, stderr: "", exitCode: 0 };
  };
  const client = (overrides = {}) => dockerWarmPool({ ...options, ...overrides }, { runner, checkAvailable: async () => true });
  return { client, runner, containers, fault, calls, creates: () => creates, options };
}

test("multiple clients race for idle and cold slots without exceeding capacity or recycling a checkout", async (ctx) => {
  const { client, containers, creates } = fixture(ctx, 2);
  await client().reconcile(1);
  const results = await Promise.all(Array.from({ length: 10 }, () => client().acquire()));
  const allocated = results.filter((x) => x !== undefined);
  expect(allocated.map((x) => x.warm).sort()).toEqual([false, true]);
  expect(new Set(allocated.map((x) => x.id)).size).toBe(2);
  expect(creates()).toBe(2);
  await client().reconcile(0);
  expect(containers.size).toBe(2);
  for (const lease of allocated) await client().release(lease.key);
  expect(containers.size).toBe(0);
  const fresh = (await client().acquire())!;
  expect(allocated.map((x) => x.id)).not.toContain(fresh.id);
  await client().release(allocated[0]!.key);
  expect(containers.has(fresh.id)).toBe(true);
  await client().release(fresh.key);
});

test("a lost start reply recovers the original idle worker and failed deletion retains capacity", async (ctx) => {
  const { client, containers, fault, creates } = fixture(ctx);
  fault.loseStart = true;
  await expect(client().reconcile(1)).rejects.toThrow(/incomplete/);
  await client().reconcile(1);
  const worker = (await client().acquire())!;
  expect(worker.warm).toBe(true);
  expect(creates()).toBe(1);
  fault.failRemove = true;
  await expect(client().release(worker.key)).rejects.toThrow();
  expect(await client().acquire()).toBeUndefined();
  fault.failRemove = false;
  await client().reconcile(0);
  expect(containers.size).toBe(0);
});

test("a scale down fences an outstanding preflight without leaking a slot", async (ctx) => {
  const { client, creates, fault } = fixture(ctx);
  let signal!: () => void;
  let unblock!: () => void;
  const entered = new Promise<void>((resolve) => {
    signal = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  fault.beforeInfo = async () => {
    signal();
    await resume;
  };
  const pending = client().reconcile(1);
  await entered;
  await client().reconcile(0);
  unblock();
  await expect(pending).rejects.toThrow(/incomplete/);
  expect(creates()).toBe(0);
  expect((await client().acquire())?.warm).toBe(false);
});

test("failed engine checks do not consume a permanent slot, stale containers never reach callers", async (ctx) => {
  const { client, containers, fault } = fixture(ctx);
  fault.blocked = true;
  await expect(client().acquire()).rejects.toThrow(/Engine changed/);
  fault.blocked = false;
  await client().reconcile(1);
  for (const c of containers.values()) c.running = false;
  await expect(client().acquire()).rejects.toThrow(/unresolved/);
  await client().reconcile(0);
  expect(containers.size).toBe(0);
});

test("expiry covers idle time and cleans abandoned checkouts after controller restart", async (ctx) => {
  const { client, containers, options } = fixture(ctx, 2);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  ctx.onTestFinished(() => clock.mockRestore());
  await client().reconcile(2);
  clock.mockReturnValue(now + 100);
  expect((await client().acquire())?.expiresAtMs).toBe(now + options.ttlMs);
  clock.mockReturnValue(now + options.ttlMs);
  await client().reconcile(0);
  expect(containers.size).toBe(0);
});

test("rejects changed configuration before handing out an idle slot", async (ctx) => {
  const { client } = fixture(ctx);
  expect(() => client({ image: "latest" })).toThrow(/digest/);
  await expect(client().reconcile(2)).rejects.toThrow(/target/);
  await client().reconcile(1);
  for (const changed of [{ tenant: "other" }, { engineId: "other" }, { capacity: 10 }, { ttlMs: 10000 }]) {
    await expect(client(changed).acquire()).rejects.toThrow(/binding/);
  }
  await client().reconcile(0);
});

test("warm checkout uses just two read-only calls and rejects a changed owner", async (ctx) => {
  const { client, containers, calls } = fixture(ctx);
  await client().reconcile(1);
  calls.length = 0;
  const container = [...containers.values()][0]!;
  const owner = container.owner;
  container.owner = "not-ours";
  await expect(client().acquire()).rejects.toThrow(/ownership/);
  expect(calls).toEqual(["info", "inspect"]);
  container.owner = owner;
  await client().reconcile(0);
  expect(containers.size).toBe(0);
});

test("rejects images that would leave anonymous volumes on both checkout paths", async (ctx) => {
  const { client, creates, fault } = fixture(ctx);
  fault.volume = true;
  await expect(client().acquire()).rejects.toThrow(/without volumes/);
  await expect(client().reconcile(1)).rejects.toThrow(/incomplete/);
  expect(creates()).toBe(0);
  await client().reconcile(0);
});

test("binds required resource controls and rechecks the effective limits at checkout", async (ctx) => {
  const { client, options, runner, fault, containers } = fixture(ctx);
  const sandboxLimits = { cpu: 0.25, memoryMb: 64, pids: 16 };
  const pool = dockerWarmPool(options, { runner, checkAvailable: async () => true, sandboxLimits });
  await pool.reconcile(1);
  await expect(client().acquire()).rejects.toThrow(/binding/);
  sandboxLimits.pids = 17;
  fault.pids = 17;
  await expect(pool.acquire()).rejects.toThrow(/cgroup/);
  await pool.reconcile(0);
  expect(containers.size).toBe(0);
});
