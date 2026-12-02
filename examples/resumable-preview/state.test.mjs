import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runPreview } from "./state.mjs";

const config = {
  neonProject: "demo",
  neonParent: "br-parent",
  neonDatabase: "app",
  neonRole: "app",
  gcpProject: "project",
  location: "us-central1",
  image: "us-docker.pkg.dev/project/repo/image@sha256:" + "a".repeat(64),
  serviceAccount: "runtime@project.iam.gserviceaccount.com"
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "capsule-state-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  function resource(kind) {
    let remote = null;
    return {
      async find() {
        return remote;
      },
      async create(name, owner) {
        assert.equal(name, "capsule-" + owner);
        calls.push(kind + ".create");
        remote = { owned: true, id: kind + "-id" };
        return remote;
      },
      async remove(name, id) {
        assert.equal(id, kind + "-id");
        calls.push(kind + ".remove");
        remote = null;
      },
      async check(name, id, owner, branch) {
        assert.equal(branch, "neon-id");
        return { url: "https://preview.run.app", branchId: branch, revision: "rev" };
      },
      async connectionUri() {
        return "postgresql://example.invalid";
      }
    };
  }
  const providers = { neon: resource("neon"), service: resource("service") };
  return { dir, calls, providers, run: (action, plan = config) => runPreview(action, plan, join(dir, "state.db"), providers) };
}

test("plan is offline, apply converges and destroy is repeatable", async (t) => {
  const { dir, calls, run } = await fixture(t);
  assert.equal((await run("plan")).status, "planned");
  assert.deepEqual(await readdir(dir), []);
  const applied = await run("apply");
  assert.equal(applied.status, "applied");
  assert.deepEqual(applied.health, { url: "https://preview.run.app", branchId: "neon-id", revision: "rev" });
  assert.equal((await run("apply")).status, "unchanged");
  await assert.rejects(run("destroy", { ...config, neonProject: "other" }), /Config differs/);
  assert.equal((await run("destroy")).status, "destroyed");
  assert.equal((await run("destroy")).owner, applied.owner);
  assert.deepEqual(calls, ["neon.create", "service.create", "service.remove", "neon.remove"]);
});

test("unresolved creates retain durable intent and cannot be replayed or declared destroyed", async (t) => {
  const { run, providers, calls } = await fixture(t);
  providers.neon.create = async () => {
    calls.push("ambiguous");
    throw new Error("response lost");
  };
  await assert.rejects(run("apply"), /response lost/);
  assert.equal((await run("plan")).resources.neon.phase, "creating");
  await assert.rejects(run("apply"), /not visible/);
  await assert.rejects(run("destroy"), /unresolved create/);
  assert.deepEqual(calls, ["ambiguous"]);
});

test("pins the first verified revision after a failed probe and rejects replacement revisions", async (t) => {
  const { providers, run, calls } = await fixture(t);
  const check = providers.service.check;
  providers.service.check = async () => {
    throw new Error("health request interrupted");
  };
  await assert.rejects(run("apply"), /health request interrupted/);
  assert.equal((await run("plan")).resources.service.phase, "ready");

  providers.service.check = check;
  assert.equal((await run("apply")).status, "applied");
  providers.service.check = async (...args) => ({ ...(await check(...args)), revision: "replacement" });
  await assert.rejects(run("apply"), /differs from the verified preview/);
  providers.service.check = check;
  assert.equal((await run("apply")).status, "unchanged");
  assert.deepEqual(calls, ["neon.create", "service.create"]);
});

test("a fresh name collision and a replacement resource cannot be adopted or destroyed", async (t) => {
  const { run, providers, calls } = await fixture(t);
  const find = providers.neon.find;
  providers.neon.find = async () => ({ id: "stranger", owned: false });
  await assert.rejects(run("apply"), /occupied/);
  providers.neon.find = find;
  await run("apply");
  providers.service.find = async () => ({ id: "replacement", owned: true });
  await assert.rejects(run("destroy"), /immutable ID/);
  assert.deepEqual(calls, ["neon.create", "service.create"]);
});

test("a second process lock prevents another apply during provider awaits", async (t) => {
  const { run, providers, calls } = await fixture(t);
  const create = providers.neon.create;
  providers.neon.create = async (...args) => {
    await assert.rejects(run("apply"), /locked/);
    return create(...args);
  };
  await run("apply");
  assert.deepEqual(calls, ["neon.create", "service.create"]);
});

test("a renamed branch keeps its delete intent until the immutable ID is confirmed absent", async (t) => {
  const { run, providers } = await fixture(t);
  await run("apply");
  providers.neon.find = async () => null;
  providers.neon.remove = async (_name, id) => {
    assert.equal(id, "neon-id");
    throw new Error("ownership changed");
  };
  await assert.rejects(run("destroy"), /ownership changed/);
  assert.equal((await run("plan")).resources.neon.phase, "deleting");
});

test("debug retention survives reopen, cannot renew and reaps both resources at expiry", async (t) => {
  const { dir, providers, calls, run } = await fixture(t);
  const ready = await run("apply");
  let timestamp = 1000;
  const resume = (action) => runPreview(action, config, join(dir, "state.db"), providers, { now: () => timestamp });
  assert.equal((await resume("reap")).status, "no-retention");
  const retained = await resume("retain");
  assert.equal(retained.expiresAt, timestamp + 3_600_000);
  timestamp = retained.expiresAt - 1;
  assert.deepEqual(await resume("retain"), retained);
  assert.deepEqual(await resume("reap"), retained);
  assert.equal((await resume("apply")).owner, ready.owner);
  timestamp++;
  await assert.rejects(resume("retain"), /expired/);
  await assert.rejects(resume("apply"), /expired/);
  const remove = providers.neon.remove;
  providers.neon.remove = async () => {};
  await assert.rejects(resume("reap"), /deletion not yet confirmed/);
  providers.neon.remove = remove;
  const destroyed = await resume("reap");
  assert.equal(destroyed.remainingOwnedResources, 0);
  assert.deepEqual(await resume("reap"), destroyed);
  assert.deepEqual(calls, ["neon.create", "service.create", "service.remove", "neon.remove"]);
});
