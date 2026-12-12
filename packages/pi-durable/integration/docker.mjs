// From the package directory after build: PI_DOCKER_IMAGE=node@sha256:... node --test integration/docker.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { createEnvConformance } from "@earendil-works/pi-durable/testing";
import { cleanupWorkspace, openWorkspace } from "../dist/index.js";
import { compareFiles, compareTools, compareSpecialFiles, compareNames } from "./differential.mjs";

const image = process.env.PI_DOCKER_IMAGE;
assert.match(image ?? "", /@sha256:[a-f0-9]{64}$/, "Set PI_DOCKER_IMAGE to a locally available immutable image");
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 30000 }).trim();

function containers({ scope, conversationId }) {
  const key = createHash("sha256")
    .update(JSON.stringify([scope, conversationId, 0]))
    .digest("hex");
  return docker("ps", "-aq", "--no-trunc", "--filter", "label=capsule.pi.key=" + key)
    .split("\n")
    .filter(Boolean);
}

// The suite only inspects and cleans up resources with a fresh random scope for each fixture.
async function fixture(run) {
  const stateDir = await mkdtemp(join(tmpdir(), "capsule-pi-"));
  const options = { scope: randomUUID(), conversationId: randomUUID(), image, stateDir };
  const leases = new Set();
  const specs = new Set();
  async function open(spec = options) {
    specs.add(spec);
    const lease = await openWorkspace(spec);
    leases.add(lease);
    return lease;
  }
  async function release(lease) {
    await lease.close();
    leases.delete(lease);
  }
  try {
    await run({ options, open, release });
  } finally {
    const results = await Promise.allSettled([...leases].map((lease) => lease.destroy()));
    const remaining = [...new Set([...specs].flatMap(containers))];
    for (const id of remaining) docker("rm", "-f", id);
    await rm(stateDir, { recursive: true, force: true });
    for (const result of results) if (result.status === "rejected") throw result.reason;
    assert.deepEqual(remaining, [], "Orphaned containers after workspace cleanup");
  }
}

const withEnv = (use) => fixture(async ({ open }) => use((await open()).env));
const cases = createEnvConformance({
  assertions: { ...assert, partialDeepEqual: assert.partialDeepStrictEqual },
  listFiles: true,
  withEnv
});
for (const entry of cases) test("Pi conformance: " + entry.name, entry.run);

test("Pi differential: 60 seeds x 25 file operations", () => withEnv(compareFiles));
test("Pi differential: read and bash tools", () => withEnv(compareTools));
test("Pi differential: non-UTF-8 names against Linux Node fs", () => withEnv(compareNames));
test("Pi differential: devices, FIFO and directory reads", () => withEnv(compareSpecialFiles));

test("Concurrent opens create one sandbox, preserve env.id and leave no duplicate", () =>
  fixture(async ({ options, open, release }) => {
    const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => open()));
    const winners = attempts.filter((result) => result.status === "fulfilled");
    assert.equal(winners.length, 1);
    for (const result of attempts) if (result.status === "rejected") assert.match(result.reason.message, /busy|lease|locked/i);
    const first = winners[0].value;
    assert.deepEqual(containers(options), [first.sandboxId]);
    const envId = first.env.id;
    assert.equal(first.environment(options), first.env);
    assert.throws(() => first.environment({ conversationId: randomUUID() }));
    await assert.rejects(cleanupWorkspace(options, 0), /busy|lease/i);
    getOrThrow(await first.env.writeFile("counter", "once", context));
    await release(first);
    assert.throws(() => first.environment(options));
    await assert.rejects(open({ ...options, image: "node:latest" }), /target|digest/i);
    const second = await open();
    assert.equal(second.sandboxId, first.sandboxId);
    assert.equal(second.env.id, envId);
    assert.equal(getOrThrow(await second.env.readTextFile("counter", context)), "once");
    assert.deepEqual(containers(options), [first.sandboxId]);
  }));

test("Changing either scope or conversation isolates files and identity", () =>
  fixture(async ({ options, open }) => {
    const first = await open();
    getOrThrow(await first.env.writeFile("private.txt", "first", context));
    const peers = [first, await open({ ...options, scope: randomUUID() }), await open({ ...options, conversationId: randomUUID() })];
    assert.equal(new Set(peers.map((peer) => peer.env.id)).size, 3);
    assert.equal(new Set(peers.map((peer) => peer.sandboxId)).size, 3);
    for (const peer of peers.slice(1)) {
      assert.equal((await peer.env.readTextFile("private.txt", context)).error?.code, "not_found");
      getOrThrow(await peer.env.writeFile("private.txt", "peer", context));
    }
    assert.equal(getOrThrow(await first.env.readTextFile("private.txt", context)), "first");
  }));

test("Lost sandbox refuses reattach twice, without creating a replacement", () =>
  fixture(async ({ options, open, release }) => {
    const first = await open();
    getOrThrow(await first.env.writeFile("effect", "once", context));
    await release(first);
    assert.deepEqual(containers(options), [first.sandboxId]);
    docker("rm", "-f", first.sandboxId);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(open(), /unknown|unresolved|missing|lost|uncertain/i);
      assert.deepEqual(containers(options), []);
    }
  }));

test("A closed handle cannot write after another client reacquires the sandbox", () =>
  fixture(async ({ open, release }) => {
    const first = await open();
    getOrThrow(await first.env.writeFile("record", "old", context));
    await release(first);
    const current = await open();
    assert.equal(current.sandboxId, first.sandboxId);
    getOrThrow(await current.env.writeFile("record", "new", context));
    assert.equal((await first.env.writeFile("record", "stale", context)).ok, false);
    assert.equal((await first.env.exec("echo stale > record", undefined, context)).ok, false);
    assert.equal(getOrThrow(await current.env.readTextFile("record", context)), "new");
  }));

test("Idle reaping respects live leases, removes only expired sandboxes and is idempotent", () =>
  fixture(async ({ options, open, release }) => {
    const first = await open();
    await assert.rejects(cleanupWorkspace(options, 0), /busy|lease/i);
    await release(first);
    assert.equal(await cleanupWorkspace(options, 60000), true);
    assert.deepEqual(containers(options), [first.sandboxId]);
    assert.equal(await cleanupWorkspace(options, 0), false);
    assert.equal(await cleanupWorkspace(options, 0), false);
    assert.deepEqual(containers(options), []);
  }));
