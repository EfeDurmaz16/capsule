import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { Capsule } from "@capsule-sdk/core";
import { docker, dockerWorkerPool, runDocker } from "./index.js";

const limits = { cpu: 0.25, memoryMb: 64, pids: 16 };
const id = "a".repeat(64);
const inspected = id + " 250000000 67108864 16 private";
const kernel = "25000 100000\n67108864\n16\n";

function fixture(host = inspected, group = kernel) {
  const calls: string[][] = [];
  const runner = async (args: string[]) => {
    calls.push(args);
    const stdout = args[0] === "create" ? id : args[0] === "inspect" ? host : args.includes("/bin/cat") ? group : "";
    return { stdout, exitCode: 0, stderr: "" };
  };
  return { calls, client: new Capsule({ adapter: docker({ runner, checkAvailable: async () => true, sandboxLimits: limits }) }) };
}

test("applies all three limits and checks before dispatch", async () => {
  const { client, calls } = fixture();
  const box = await client.sandbox.create({});
  expect(calls[0]).toEqual(expect.arrayContaining(["--cpus", "0.25", "--memory", "64m", "--pids-limit", "16", "--cgroupns", "private"]));
  await box.exec({ command: ["true"] });
  expect(calls.map((args) => args[0])).toEqual(["create", "start", "inspect", "exec", "inspect", "exec", "exec"]);
  expect(calls.at(-1)).toEqual(["exec", id, "true"]);
});

test.each([
  [inspected.replace("16 private", "0 private"), kernel],
  [inspected, "max 100000\n67108864\n16"],
  [inspected, "25000 100000\nmax\n16"],
  [inspected, "25000 100000\n67108864\nmax"],
  [inspected, ""]
])("rolls back missing or mismatched limits", async (host, group) => {
  const { client, calls } = fixture(host, group);
  await expect(client.sandbox.create({})).rejects.toThrow();
  expect(calls.at(-1)).toEqual(["rm", "-f", id]);
});

test("attached sandbox refuses user command on limit drift and still permits cleanup", async () => {
  const { client, calls } = fixture(inspected, "");
  const box = await client.sandbox.attach({ id });
  await expect(box.exec({ command: ["never"] })).rejects.toThrow(/cgroup/);
  expect(calls.flat()).not.toContain("never");
  await box.destroy();
  expect(calls.at(-1)).toEqual(["rm", "-f", id]);
});

test.each([{ cpu: 0.0001 }, { cpu: Infinity }, { memoryMb: 0 }, { pids: -1 }, { pids: 1.5 }])("refuses invalid limits at construction", (invalid) => {
  expect(() => docker({ sandboxLimits: { ...limits, ...invalid } })).toThrow(/sandboxLimits/);
});

test.runIf(process.env.CAPSULE_DOCKER_LIMITS_SMOKE === "1")(
  "local cgroup v2 sandbox detects an operator changing its PID cap",
  async ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), "capsule-limits-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const engine = await runDocker(["info", "--format", "{{.ID}}"], { timeoutMs: 15000 });
    expect(engine.exitCode).toBe(0);
    const engineId = engine.stdout.trim();
    const image = (await runDocker(["image", "inspect", "node:22-alpine", "--format", "{{index .RepoDigests 0}}"], { timeoutMs: 5000 })).stdout.trim();
    const name = `limits-${process.pid}-${Date.now()}`;
    const request = { sandbox: { name, image, idempotencyKey: name }, requestedAtMs: Date.now(), ttlMs: 60000 };
    const host = { pull: "never", sandboxLimits: limits } as const;
    const pool = () => dockerWorkerPool({ engineId, sandboxStatePath: join(dir, "pool.sqlite"), policy: { network: { mode: "none" } } }, host);
    const worker = await pool().provision(request);
    try {
      expect(await pool().reconcile(request)).toEqual(worker);
      const box = await new Capsule({ adapter: docker(host) }).sandbox.attach({ id: worker.id });
      const result = await box.exec({ command: ["/bin/cat", "/sys/fs/cgroup/cpu.max", "/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/pids.max"] });
      expect(result.stdout).toBe(kernel);
      const update = await runDocker(["update", "--pids-limit", "20", box.handle.id], { timeoutMs: 5000 });
      expect(update.exitCode).toBe(0);
      await expect(box.exec({ command: ["true"] })).rejects.toThrow(/limits/);
      await expect(pool().reconcile(request)).rejects.toThrow(/limits/);
    } finally {
      expect(await pool().release(name)).toEqual({ status: "absent" });
    }
  },
  60000
);
