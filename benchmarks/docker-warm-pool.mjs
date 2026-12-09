// Opt in with a trusted, preloaded image digest. Never pull images or sweep arbitrary containers.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerWarmPool, runDocker } from "../packages/docker/dist/index.js";

const image = process.argv[2];
if (!image) throw new Error("Pass the digest of a local image with sh, mkdir and sleep.");
async function docker(...args) {
  const result = await runDocker(args, { timeoutMs: 10000 });
  assert.equal(result.exitCode, 0, result.stderr);
  return result.stdout.trim();
}
const engineId = await docker("info", "--format", "{{.ID}}");
await docker("image", "inspect", image, "--format", "{{.Id}}");
const seen = new Set();
for (const mode of ["cold", "fixed", "previousBatch"]) {
  const tenant = "warm-" + randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "capsule-warm-"));
  const pool = dockerWarmPool({ sandboxStatePath: join(dir, "state.db"), engineId, tenant, image, capacity: 2, ttlMs: 300_000 });
  const samples = [];
  const started = performance.now();
  let previous = 0;
  let prefillMs = 0;
  try {
    for (const demand of [1, 2, 1]) {
      const target = mode === "cold" ? 0 : mode === "fixed" ? 2 : previous;
      const tick = performance.now();
      await pool.reconcile(target);
      prefillMs += performance.now() - tick;
      const leases = [];
      try {
        for (let i = 0; i < demand; i++) {
          const start = performance.now();
          const lease = await pool.acquire();
          assert(lease);
          leases.push(lease);
          samples.push({ warm: lease.warm, ms: Math.round(performance.now() - start) });
          assert(!seen.has(lease.id));
          seen.add(lease.id);
          await docker("exec", lease.id, "sh", "-ec", "test ! -e /tmp/claimed && echo used >/tmp/claimed");
        }
      } finally {
        for (const lease of leases) await pool.release(lease.key);
      }
      previous = demand;
    }
  } finally {
    await pool.reconcile(0);
    assert.equal(await docker("info", "--format", "{{.ID}}"), engineId);
    assert.equal(await docker("ps", "-aq", "--filter", "label=capsule_job=" + tenant), "");
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ mode, samples, prefillMs: Math.round(prefillMs), elapsedMs: Math.round(performance.now() - started) }));
}
