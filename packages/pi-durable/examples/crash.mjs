// node examples/crash.mjs IMAGE [cycles] [lanes] [new-output.jsonl] [capsule|direct]
import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { packagedDaemon } from "@earendil-works/pi-env";
import { openWorkspace } from "../dist/index.js";

const [image, count = "1", parallelism = "1", output, mode = "capsule"] = process.argv.slice(2);
const cycles = Number(count);
const lanes = Number(parallelism);
assert.match(image ?? "", /@sha256:[0-9a-f]{64}$/, "Pass a pinned Docker image, e.g. node@sha256:...");
assert.ok(Number.isSafeInteger(cycles) && Number.isSafeInteger(lanes) && lanes > 0 && lanes <= cycles && lanes <= 16);
assert.ok(mode === "capsule" || mode === "direct");
if (output) writeFileSync(output, "", { flag: "wx", mode: 0o600 });
const sha = (value) => createHash("sha256").update(value).digest("hex");
const docker = async (...args) => (await promisify(execFile)("docker", args, { timeout: 15_000 })).stdout.trim();
const run = randomUUID();
const rows = [];
function log(row) {
  const line = JSON.stringify(row);
  if (output) appendFileSync(output, line + "\n");
  else console.log(line);
}
log({ event: "run", run, image, cycles, lanes, mode, node: process.version, started: new Date().toISOString() });

// The baseline holds the lease in the supervisor and starts a fresh Pi connection
// without Capsule's reattachment checks. Never attach to an arbitrary existing ID.
async function baseline({ sandboxId, env }) {
  const arch = await docker("image", "inspect", "--format", "{{.Architecture}}", image);
  const digest = sha(readFileSync(packagedDaemon({ platform: "linux", arch: arch === "amd64" ? "x64" : arch })));
  const path = "/usr/local/bin/capsule-pi-env-" + digest;
  const command = ["docker", "exec", "-i", "--user", "1000:1000", "--env", "HOME=/home/node", sandboxId, path];
  return { command, sandboxId, id: env.id };
}

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    stopping = true;
  });

async function lane(number) {
  // Each fresh Pi 1.10 SQLite database allocates root ID 1. Scope by database too.
  const scope = "crash-" + run + "-" + number;
  const conversationId = "1";
  const key = sha(JSON.stringify([scope, conversationId, 0]));
  const stateDir = mkdtempSync(join(tmpdir(), "capsule-pi-"));
  const options = { scope, conversationId, stateDir, image };
  const containers = async () => (await docker("ps", "-aq", "--no-trunc", "--filter", "label=capsule.pi.key=" + key)).split("\n").filter(Boolean);
  const total = Math.floor(cycles / lanes) + Number(number < cycles % lanes);
  const record = (row) => log({ lane: number, ...row });
  let owner, previous, killedAt;
  try {
    if (mode === "direct") owner = await openWorkspace(options);
    const direct = owner ? await baseline(owner) : undefined;
    for (let i = 0; i <= total; i++) {
      if (stopping) throw new Error("Benchmark stopped");
      const last = i === total;
      const launch = performance.now();
      const child = fork(new URL("./harness-worker.mjs", import.meta.url), [], { timeout: 60_000, killSignal: "SIGKILL" });
      let armed, smoke, verified, killTime;
      child.on("message", (message) => {
        if (message.event === "smoke") smoke = message;
        if (message.event === "verified") {
          const now = performance.now();
          verified = { ...message, restartMs: now - launch, recoveryMs: now - killedAt };
        }
        if (message.event === "armed") {
          armed = message;
          killTime = performance.now();
          child.kill("SIGKILL");
        }
      });
      child.send({ options, previous, last, direct });
      const [code, signal] = await once(child, "exit");
      if (last) assert.equal(code, 0, "Harness restart failed");
      else {
        assert.ok(armed, "Harness exited before durable shell marker");
        assert.equal(signal, "SIGKILL");
      }
      const ids = await containers();
      assert.deepEqual(ids, [(smoke ?? verified).sandboxId], "Expected exactly one matching container");
      if (i === 0) record(smoke);
      else {
        assert.equal(verified.index, i);
        verified.containers = ids.length;
        record(verified);
        rows.push(verified);
      }
      previous = armed;
      killedAt = killTime;
    }
  } finally {
    const begin = performance.now();
    if (owner || (await containers()).length) await (owner ?? (await openWorkspace(options))).destroy();
    const orphans = (await containers()).length;
    record({ event: "cleanup", cleanupMs: performance.now() - begin, orphans });
    assert.equal(orphans, 0);
    rmSync(stateDir, { recursive: true });
  }
}

function percentiles(field) {
  const values = rows.map((r) => r[field]).sort((a, b) => a - b);
  return Object.fromEntries([50, 95, 99].map((p) => ["p" + p, values[Math.ceil((values.length * p) / 100) - 1]]));
}

const started = performance.now();
const results = await Promise.allSettled(Array.from({ length: lanes }, (_, i) => lane(i)));
const failed = results.filter((r) => r.status === "rejected");
const summary = {
  event: "summary",
  mode,
  cycles,
  verified: rows.length,
  failedLanes: failed.length,
  elapsedMs: performance.now() - started,
  openMs: percentiles("openMs"),
  verifyMs: percentiles("verifyMs"),
  restartMs: percentiles("restartMs"),
  recoveryMs: percentiles("recoveryMs")
};
log(summary);
if (output) console.log(JSON.stringify(summary));
if (failed.length)
  throw new AggregateError(
    failed.map((r) => r.reason),
    "Failed benchmark"
  );
assert.equal(rows.length, cycles);
