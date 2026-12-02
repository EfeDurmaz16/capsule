import assert from "node:assert/strict";
import { test } from "node:test";
import { createServiceResource } from "./service.mjs";

const config = {
  gcpProject: "test-project",
  gcpProjectNumber: "1234",
  location: "us-central1",
  serviceAccount: "preview@test-project.iam.gserviceaccount.com",
  image: "example/image@sha256:" + "a".repeat(64)
};
const name = "capsule-preview";
const path = `projects/test-project/locations/us-central1/services/${name}`;
const revision = name + "-00001-abc";
const owner = "local-preview";
const id = "service-uid";
const branchId = "br-fixture";
const audience = "https://capsule-preview-123.us-central1.run.app";
const health = { database: "ok", revision, branchId };

function fixture(overrides = {}, reply = health) {
  const calls = [];
  const service = {
    name: path,
    uid: id,
    etag: "observed",
    labels: { "capsule-owner": owner },
    uri: audience,
    terminalCondition: { state: "CONDITION_SUCCEEDED" },
    latestCreatedRevision: path + "/revisions/" + revision,
    latestReadyRevision: path + "/revisions/" + revision,
    template: { containers: [{ image: config.image }] },
    ...overrides
  };
  const client = {
    async getService(fullName) {
      assert.equal(fullName, path);
      return service;
    },
    async createService(serviceName, body) {
      calls.push(["create", serviceName, body]);
      return { done: true, response: service };
    },
    async awaitOperation(operation) {
      return operation;
    },
    async deleteService(fullName, options) {
      calls.push(["delete", fullName, options]);
      return { done: true };
    }
  };
  const resource = createServiceResource(config, {
    client,
    async getIdToken(uri) {
      calls.push(["token", uri]);
      return "test-id-token";
    },
    async fetch(url, init) {
      calls.push(["fetch", url.href, init]);
      return Response.json(reply);
    }
  });
  return { resource, calls };
}

test("creates one private revision and binds its provider UID and ownership label", async () => {
  const { resource, calls } = fixture();
  assert.deepEqual(await resource.create(name, owner, "fixture-database-uri"), { id, owned: true });
  const [action, serviceName, body] = calls[0];
  assert.equal(action, "create");
  assert.equal(serviceName, name);
  assert.deepEqual(body.labels, { "capsule-owner": owner });
  assert.equal(body.invokerIamDisabled, false);
  assert.equal(body.template.serviceAccount, config.serviceAccount);
  assert.deepEqual(body.template.scaling, { minInstanceCount: 0, maxInstanceCount: 1 });
  assert.equal(body.template.containers[0].image, config.image);
  assert.deepEqual(body.template.containers[0].env, [{ name: "DATABASE_URL", value: "fixture-database-uri" }]);
  assert.deepEqual(await resource.find(name, "other"), { id, owned: false });
});

test("protects changed UID, ownership and resource version before deletion", async () => {
  const { resource, calls } = fixture();
  await assert.rejects(resource.remove(name, "old", owner), /ownership or UID/);
  await assert.rejects(resource.remove(name, id, "other"), /ownership or UID/);
  assert.equal(calls.length, 0);
  await resource.remove(name, id, owner);
  assert.deepEqual(calls, [["delete", path, { etag: "observed" }]]);
  await assert.rejects(fixture({ etag: "" }).resource.remove(name, id, owner), /precondition/);
});

test("authenticates to the observed service and requires the intended branch and revision", async () => {
  const { resource, calls } = fixture();
  assert.deepEqual(await resource.check(name, id, owner, branchId), { url: audience, revision, branchId });
  assert.deepEqual(calls[0], ["token", audience]);
  assert.equal(calls[1][1], audience + "/healthz");
  assert.equal(calls[1][2].headers.authorization, "Bearer test-id-token");
  assert.equal(calls[1][2].redirect, "error");
  for (const invalid of [
    { ...health, revision: "stale" },
    { ...health, branchId: "br-parent" }
  ]) {
    await assert.rejects(fixture({}, invalid).resource.check(name, id, owner, branchId), /branch and revision/);
  }
});

test("rejects unexpected URL, resource identity, revision, policy or image before obtaining credentials", async () => {
  for (const changed of [
    { uri: "https://unrelated.example" },
    { uri: audience + "/healthz" },
    { name: path + "-unrelated" },
    { uid: "changed" },
    { labels: {} },
    { latestReadyRevision: "old-revision" },
    { invokerIamDisabled: true },
    { template: { containers: [{ image: "other" }] } }
  ]) {
    const { resource, calls } = fixture(changed);
    await assert.rejects(resource.check(name, id, owner, branchId));
    assert.deepEqual(calls, []);
  }
});

test("accepts the configured project number in canonical service names", async () => {
  const { resource } = fixture({ name: path.replace("test-project", "1234") });
  assert.deepEqual(await resource.find(name, owner), { id, owned: true });
  await assert.rejects(fixture({ name: path.replace("test-project", "12345") }).resource.find(name, owner), /identity/);
});
