// Opt-in local Docker benchmark. The normal benchmark suite never runs this module.
import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { loadPackage } from "./lib/packages.mjs";
import { percentile, sha256, MiB } from "./lib/measure.mjs";

const image = "busybox@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662";
const expected = sha256(Buffer.alloc(4 * MiB));
const label = "capsule.benchmark.density";
const timeoutMs = 15_000;
const limits = [
  "--cgroupns=private",
  "--cpus=0.25",
  "--memory=32m",
  "--memory-swap=32m",
  "--pids-limit=16",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--read-only",
  "--user=65534:65534"
];
// Sample inside the exec to avoid a second pair of Docker round trips per request.
const command = [
  "sh",
  "-ec",
  `
cd /sys/fs/cgroup
[ "$(cat memory.max)" = 33554432 ]
[ "$(cat pids.max)" = 16 ]
awk '$1 != "max" && $1 > 0 && $1 * 4 == $2 { ok = 1 } END { exit !ok }' cpu.max
awk '$1 == "usage_usec" { print $2 }' cpu.stat
dd if=/dev/zero bs=65536 count=64 2>/dev/null | sha256sum
awk '$1 == "usage_usec" { print $2 }' cpu.stat
cat memory.peak
`
];

export function options(args) {
  const { values } = parseArgs({ args, options: { workers: { type: "string" }, rounds: { type: "string", default: "3" } } });
  if (!/^([1-9]|10)$/.test(values.workers) || !/^([1-9]|1[0-9]|20)$/.test(values.rounds)) {
    throw new Error("Usage: node benchmarks/docker-density.mjs --workers 1..10 [--rounds 1..20]");
  }
  return { workers: Number(values.workers), rounds: Number(values.rounds) };
}

export function sample(result) {
  const [before, hash, dash, after, peak, ...extra] = result.stdout.trim().split(/\s+/);
  if (
    result.exitCode !== 0 ||
    hash !== expected ||
    dash !== "-" ||
    extra.length ||
    ![before, after, peak].every((n) => /^\d+$/.test(n) && Number.isSafeInteger(Number(n))) ||
    Number(after) < Number(before) ||
    Number(peak) <= 0
  ) {
    throw new Error("Bad digest or cgroup v2 measurements");
  }
  return { cpuUs: Number(after) - Number(before), peakBytes: Number(peak) };
}

function distribution(values) {
  return { count: values.length, p50: percentile(values, 50), p95: percentile(values, 95), p99: percentile(values, 99) };
}

// Reconcile even when create succeeded in Docker but never returned a handle to Capsule.
export async function sweep(cli, runId) {
  const list = async () => {
    const ids = (await cli(["ps", "-aq", "--no-trunc", "--filter", "label=" + label + "=" + runId])).split(/\s+/).filter(Boolean);
    if (ids.some((id) => !/^[a-f0-9]{64}$/.test(id))) throw new Error("Invalid Docker ID");
    return ids;
  };
  const remaining = await list();
  if (remaining.length) await cli(["rm", "-f", ...remaining]);
  if ((await list()).length) throw new Error("Residual containers found");
  return { verified: true, reaped: remaining.length };
}

export async function measure({ workers, rounds }, capsule, cli, signal) {
  const runId = randomUUID();
  const boxes = [];
  const errors = [];
  const startup = [];
  const samples = [];
  let elapsedMs = 0;
  let cleanup = { verified: false };
  const record = async (stage, items, task) => {
    const results = await Promise.allSettled(items.map(async (item) => task(item)));
    results.forEach((result, index) => {
      if (result.status === "rejected") errors.push({ stage, index: items[index].index ?? index, reason: result.reason?.name ?? "Error" });
    });
  };
  try {
    await record(
      "create",
      Array.from({ length: workers }, (_, i) => i),
      async (index) => {
        signal.throwIfAborted();
        const started = performance.now();
        const box = await capsule.sandbox.create({ image, name: "density-" + runId + "-" + index, labels: { [label]: runId }, timeoutMs });
        boxes.push({ index, box });
        startup.push({ index, ms: performance.now() - started });
      }
    );
    const start = performance.now();
    for (let round = 0; round < rounds && !errors.length && !signal.aborted; round++) {
      await record("exec", boxes, async ({ index, box }) => {
        const began = performance.now();
        const result = await box.exec({ command, timeoutMs });
        const ms = performance.now() - began;
        samples.push({ index, round, ms, ...sample(result) });
      });
    }
    elapsedMs = performance.now() - start;
  } finally {
    await record("destroy", boxes, ({ box }) => box.destroy());
    try {
      cleanup = await sweep(cli, runId);
      if (cleanup.reaped > 0) errors.push({ stage: "sweep", reason: "ResidualContainers" });
      if (errors.some((e) => e.stage === "create" && e.reason === "UnknownOutcomeError")) cleanup.verified = false;
    } catch (error) {
      errors.push({ stage: "sweep", reason: error.name });
    }
  }
  if (signal.aborted) errors.push({ stage: "interrupt" });
  return {
    runId,
    workers,
    rounds,
    errors,
    cleanup,
    startup,
    startupMs: distribution(startup.map((s) => s.ms)),
    execMs: distribution(samples.map((s) => s.ms)),
    elapsedMs,
    completedPerSecond: elapsedMs > 0 ? (samples.length * 1000) / elapsedMs : null,
    cpuUs: samples.reduce((total, s) => total + s.cpuUs, 0),
    maxWorkerPeakBytes: samples.length ? Math.max(...samples.map((s) => s.peakBytes)) : null,
    samples
  };
}

async function main() {
  const config = options(process.argv.slice(2));
  const { Capsule } = await loadPackage("core");
  const { docker, runDocker } = await loadPackage("docker");
  const checked = async (args) => {
    const result = await runDocker(args, { timeoutMs });
    if (result.exitCode !== 0 || result.timedOut)
      throw new Error("Docker " + (args[0].startsWith("--host=") ? args[1] : args[0]) + " failed. Check the local engine and pinned BusyBox image.");
    return result.stdout.trim();
  };
  const endpoint = await checked(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
  if (!endpoint.startsWith("unix:///")) throw new Error("Only a local Docker Unix socket is supported");
  const host = "--host=" + endpoint;
  const cli = (args) => checked([host, ...args]);
  const [version, cpus, memoryBytes, cgroup] = (await cli(["info", "--format", "{{.ServerVersion}} {{.NCPU}} {{.MemTotal}} {{.CgroupVersion}}"])).split(" ");
  if (cgroup !== "2") throw new Error("Requires cgroup v2 with memory.peak");
  await cli(["image", "inspect", image, "--format", "{{.Id}}"]);
  const runner = (args, opts) => {
    if (args[0] !== "create") return runDocker([host, ...args], opts);
    // Bound the lifetime even if the benchmark process is killed after start.
    const at = args.indexOf(image);
    if (at < 0) throw new Error("Expected the pinned image");
    return runDocker([host, "create", ...limits, ...args.slice(1, at + 1), "sleep", "600"], opts);
  };
  const capsule = new Capsule({ adapter: docker({ runner, pull: "never", checkAvailable: async () => true }), policy: { network: { mode: "none" } } });
  const controller = new AbortController();
  for (const event of ["SIGINT", "SIGTERM"]) process.on(event, () => controller.abort());
  const report = await measure(config, capsule, cli, controller.signal);
  console.log(
    JSON.stringify(
      {
        date: new Date().toISOString(),
        node: process.version,
        image,
        limits,
        engine: { version, cpus: Number(cpus), memoryBytes: Number(memoryBytes) },
        ...report
      },
      null,
      2
    )
  );
  if (report.errors.length || !report.cleanup.verified) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
