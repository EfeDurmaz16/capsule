// Opt-in local comparison. Requires BuildKit and a Docker Engine that retains local manifest digests.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Capsule, sha256 } from "@capsule-sdk/core";
import { docker, dockerWorkerPool, runDocker } from "@capsule-sdk/docker";
import { prebuildDockerWorker, type DockerWorkerBuild } from "./prebuild.js";

const base = "node@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694";
const worker = Buffer.from('#!/usr/bin/env node\nconsole.log("ready")\n');
const build: DockerWorkerBuild = { base, platform: process.arch === "arm64" ? "linux/arm64" : "linux/amd64", worker, workerSha256: sha256(worker) };
const started = performance.now();
const image = await prebuildDockerWorker(build);
const buildMs = Math.round(performance.now() - started);
assert.equal(await prebuildDockerWorker(build), image, "repeat build changed the manifest");
const engine = await runDocker(["info", "--format", "{{.ID}}"]);
assert.equal(engine.exitCode, 0);
const dir = await mkdtemp(join(tmpdir(), "capsule-image-smoke-"));
const host = { pull: "never" } as const;
const policy = { network: { mode: "none" } } as const;
const pool = dockerWorkerPool({ engineId: engine.stdout.trim(), sandboxStatePath: join(dir, "state.sqlite"), policy }, host);
const capsule = new Capsule({ adapter: docker(host), policy });
const path = "/usr/local/bin/capsule-worker";
interface Sample {
  provisionAndAttachMs: number;
  stageMs: number;
  runMs: number;
  totalMs: number;
}

const samples: { upload: Sample[]; prebuilt: Sample[] } = { upload: [], prebuilt: [] };

async function measure(prebuilt: boolean) {
  const name = "capsule-prebuild-" + randomUUID();
  const sandbox = { name, idempotencyKey: name, image: prebuilt ? image : base };
  const request = { sandbox, requestedAtMs: Date.now(), ttlMs: 60_000 };
  await writeFile(join(dir, "current.json"), JSON.stringify({ engineId: engine.stdout.trim(), request }), { mode: 0o600 });
  const start = performance.now();
  const lease = await pool.provision(request);
  try {
    const box = await capsule.sandbox.attach({ id: lease.id });
    const attached = performance.now();
    if (!prebuilt) await box.writeFile(path, worker);
    const staged = performance.now();
    const ready = await box.exec({ command: ["node", path], timeoutMs: 10_000 });
    const finished = performance.now();
    assert.equal(ready.exitCode, 0);
    assert.equal(ready.stdout.trim(), "ready");
    assert.equal(sha256(await box.readFile(path)), build.workerSha256);
    samples[prebuilt ? "prebuilt" : "upload"].push({
      provisionAndAttachMs: Math.round(attached - start),
      stageMs: Math.round(staged - attached),
      runMs: Math.round(finished - staged),
      totalMs: Math.round(finished - start)
    });
  } finally {
    assert.equal((await pool.release(name)).status, "absent");
  }
}

try {
  for (let i = 0; i < 4; i++) {
    await measure(i % 2 === 1);
    await measure(i % 2 === 0);
  }
} catch (error) {
  console.error("Retaining worker intents for reconciliation in", dir);
  throw error;
}
await rm(dir, { recursive: true, force: true });
console.log(JSON.stringify({ image, buildMs, workerBytes: worker.length, ...samples }));
