// PI_DOCKER_IMAGE=node@sha256:... node --test integration/migration.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import { cleanupWorkspace, migrateWorkspace, openWorkspace, snapshot, workspaceStatus } from "../dist/index.js";

const image = process.env.PI_DOCKER_IMAGE;
assert.match(image ?? "", /@sha256:[0-9a-f]{64}$/, "Set PI_DOCKER_IMAGE to a locally available immutable image");

function docker(...args) {
  return execFileSync("docker", args, { encoding: "utf8", timeout: 30000 }).trim();
}

test("Docker migration rejects active writers, rolls back a corrupt copy and fences the retired writer", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "pi-cutover-"));
  const scope = randomUUID();
  const conversationId = randomUUID();
  const options = { image, scope, conversationId, stateDir };
  const paths = ["a.txt", "nested/b.bin", "zero"];
  const migrate = () => migrateWorkspace(options, { provider: "docker", image }, paths);
  const containers = () =>
    [0, 1, 2].flatMap((generation) => {
      const key = createHash("sha256")
        .update(JSON.stringify([scope, conversationId, generation]))
        .digest("hex");
      return docker("ps", "-aq", "--no-trunc", "--filter", "label=capsule.pi.key=" + key)
        .split("\n")
        .filter(Boolean);
    });
  let current;
  try {
    const source = (current = await openWorkspace(options));
    const old = source.env;
    getOrThrow(await old.writeFile(paths[0], "once", ctx));
    getOrThrow(await old.writeFile(paths[1], Buffer.alloc(1024 * 1024, 13), ctx));
    getOrThrow(await old.writeFile(paths[2], "", ctx));
    getOrThrow(await old.writeFile(".env", "excluded", ctx));
    const original = await snapshot(old, paths);
    await assert.rejects(migrate(), /busy|lease/i);
    await source.close();

    // Inject a single silent corruption in a real destination after a successful first write.
    // Provisioning, transfer, verification, routing, rollback and cleanup are live.
    const write = RemoteExecutionEnv.prototype.writeFile;
    let writes = 0;
    const hook = t.mock.method(RemoteExecutionEnv.prototype, "writeFile", function (path, bytes, context) {
      assert.notEqual(this.id, old.id);
      return write.call(this, path, ++writes === 2 ? "corrupted" : bytes, context);
    });
    const failureStart = performance.now();
    try {
      await assert.rejects(migrate(), /corrupt workspace snapshot/i);
    } finally {
      hook.mock.restore();
    }
    const rollbackMs = performance.now() - failureStart;
    assert.ok(writes >= 2);
    assert.equal(workspaceStatus(options).cleanupPending, false);
    assert.deepEqual(containers(), [source.sandboxId]);
    const recovered = (current = await openWorkspace(options));
    assert.equal(recovered.sandboxId, source.sandboxId);
    assert.equal(recovered.env.id, old.id);
    assert.equal((await snapshot(recovered.env, paths)).sha256, original.sha256);
    await recovered.close();

    const start = performance.now();
    const result = await migrate();
    const migrationMs = performance.now() - start;
    assert.equal(result.cleanupPending, false);
    assert.equal(result.sha256, original.sha256);
    assert.notEqual(result.sandboxId, source.sandboxId);
    assert.deepEqual(containers(), [result.sandboxId]);
    const destination = (current = await openWorkspace(options));
    assert.equal(destination.sandboxId, result.sandboxId);
    assert.notEqual(destination.env.id, old.id);
    assert.throws(() => recovered.environment({ conversationId }), /lease/i);
    assert.equal((await recovered.env.writeFile(paths[0], "stale", ctx)).ok, false);
    assert.equal((await snapshot(destination.env, paths)).sha256, original.sha256);
    assert.equal((await destination.env.fileInfo(".env", ctx)).error?.code, "not_found");
    await destination.destroy();
    assert.deepEqual(containers(), []);
    t.diagnostic(JSON.stringify({ image, sha256: result.sha256, bytes: 1048580, files: paths.length, rollbackMs, migrationMs, orphans: 0 }));
  } finally {
    try {
      await current?.close();
      await cleanupWorkspace(options, 0);
    } finally {
      for (const id of containers()) docker("rm", "-f", id);
      await rm(stateDir, { recursive: true, force: true });
    }
  }
});
