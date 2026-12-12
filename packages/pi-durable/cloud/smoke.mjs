import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";

const image = process.env.E2B_TEMPLATE_ID;
const missing = ["E2B_API_KEY", "E2B_TEMPLATE_ID"].filter((name) => !process.env[name]?.trim());
if (process.env.PI_E2B_LIVE !== "1" || missing.length) {
  console.log(JSON.stringify({ provider: "e2b", live: false, missing, optedIn: process.env.PI_E2B_LIVE === "1" }));
  process.exit(2);
}

const { openWorkspace, migrateWorkspace, cleanupWorkspace } = await import("../dist/index.js");
const stateDir = await mkdtemp(join(tmpdir(), "pi-e2b-"));
const identity = { stateDir, scope: "smoke", conversationId: randomBytes(16).toString("hex") };
const cloud = { ...identity, provider: "e2b", image };
const docker = process.env.PI_DOCKER_IMAGE;
const data = randomBytes(256 * 1024);
const stats = { provider: "e2b", live: true, migration: Boolean(docker) };
let workspace;
try {
  const start = performance.now();
  workspace = await openWorkspace(docker ? { ...identity, image: docker } : cloud);
  stats.provisionMs = performance.now() - start;
  assert.ok((await workspace.env.writeFile("fixture.bin", data, ctx)).ok);
  const result = await workspace.env.exec("printf 'once\\n' >> count", undefined, ctx);
  assert.ok(result.ok && result.value.exitCode === 0);
  let id = workspace.sandboxId;
  await workspace.close();
  if (docker) {
    const beforeMove = performance.now();
    const move = await migrateWorkspace({ ...identity, image: docker }, cloud, ["fixture.bin", "count"]);
    stats.migrationMs = performance.now() - beforeMove;
    assert.notEqual(move.sandboxId, id);
    id = move.sandboxId;
    assert.ok(!move.cleanupPending);
  }
  const beforeConnect = performance.now();
  workspace = await openWorkspace(cloud);
  stats.reattachMs = performance.now() - beforeConnect;
  assert.ok(id === workspace.sandboxId);
  const read = await workspace.env.readBinaryFile("fixture.bin", ctx);
  assert.ok(read.ok && data.equals(read.value));
  const count = await workspace.env.readTextFile("count", ctx);
  assert.ok(count.ok && count.value === "once\n");
  const check = await workspace.env.exec("test -s fixture.bin", undefined, ctx);
  assert.ok(check.ok && check.value.exitCode === 0);
} finally {
  const beforeCleanup = performance.now();
  try {
    await workspace?.close();
  } finally {
    assert.equal(await cleanupWorkspace(identity, 0), false);
    await rm(stateDir, { recursive: true, force: true });
    stats.cleanupMs = performance.now() - beforeCleanup;
  }
}
console.log(JSON.stringify({ ...stats, verified: true }));
