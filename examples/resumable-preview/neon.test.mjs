import assert from "node:assert/strict";
import test from "node:test";
import { createNeonResource } from "./neon.mjs";

const owner = "bf36e39c-a5f2-4e5e-bb80-e01553ce0f2d";
const name = "capsule-" + owner;
const config = { neonProject: "project", neonParent: "br-parent", neonDatabase: "preview", neonRole: "preview-owner" };
const branch = { name, id: "br-child", project_id: config.neonProject, parent_id: config.neonParent, default: false, protected: false };
const path = "/api/v2/projects/project/branches";

function fixture(handle) {
  return createNeonResource(config, {
    apiKey: "test-key",
    fetch: async (url, init) => {
      assert.equal(url.origin, "https://console.neon.tech");
      assert.equal(init.headers.authorization, "Bearer test-key");
      const result = handle(init.method, url, init.body && JSON.parse(init.body));
      return Response.json(result ?? { message: "Not found" }, { status: result ? 200 : 404 });
    }
  });
}

test("branches from the configured parent with a read-write endpoint and binds connection lookup to the returned branch", async () => {
  const resource = fixture((method, url, body) => {
    if (method === "POST") {
      assert.equal(url.pathname, path);
      assert.deepEqual(body, { branch: { name, parent_id: "br-parent" }, endpoints: [{ type: "read_write" }] });
      return { branch };
    }
    assert.equal(url.pathname, "/api/v2/projects/project/connection_uri");
    assert.deepEqual(Object.fromEntries(url.searchParams), { branch_id: branch.id, role_name: "preview-owner", database_name: "preview", pooled: "false" });
    return { uri: "postgresql://test@db.invalid/preview" };
  });
  assert.deepEqual(await resource.create(name, owner), { id: branch.id, owned: true });
  assert.equal(await resource.connectionUri(branch.id), "postgresql://test@db.invalid/preview");
});

test("resolves exact names across pages and refuses ambiguous matches", async () => {
  let duplicate = false;
  const resource = fixture((method, url) => {
    assert.equal(url.pathname, path);
    assert.equal(url.searchParams.get("search"), name);
    assert.equal(method, "GET");
    if (url.searchParams.get("cursor") === "next") return { branches: [branch] };
    return { branches: [duplicate ? branch : { ...branch, name: name + "-other" }], pagination: { next: "next" } };
  });
  assert.deepEqual(await resource.find(name, owner), { id: branch.id, owned: true });
  duplicate = true;
  await assert.rejects(resource.find(name, owner), /Ambiguous/);
});

test("refuses deletion across project, parent, name, or ID drift and protects default branches", async () => {
  for (const changed of [
    { project_id: "other" },
    { parent_id: "br-other" },
    { name: "someone-else" },
    { id: "br-other" },
    { default: true },
    { protected: true }
  ]) {
    const resource = fixture((method, url) => {
      assert.equal(method, "GET");
      assert.equal(url.pathname, path + "/" + branch.id);
      return { branch: { ...branch, ...changed } };
    });
    await assert.rejects(resource.remove(name, branch.id, owner), /identity|ownership/);
  }
});

test("cleanup verifies provider absence and keeps unresolved deletion retryable", async () => {
  let gone = false;
  let deletes = 0;
  const resource = fixture((method, url) => {
    assert.equal(url.pathname, path + "/" + branch.id);
    if (method === "DELETE") {
      deletes++;
      return { branch };
    }
    return gone ? undefined : { branch };
  });
  await assert.rejects(resource.remove(name, branch.id, owner), /unconfirmed/);
  gone = true;
  await resource.remove(name, branch.id, owner);
  assert.equal(deletes, 1);
});

test("rejects forged naming, parent deletion and invalid branch locators before dispatch", async () => {
  const resource = fixture(() => assert.fail("Called provider"));
  await assert.rejects(resource.create(name + "-other", owner), /owner/);
  await assert.rejects(resource.remove(name, config.neonParent, owner), /ID/);
  await assert.rejects(resource.connectionUri(".."), /ID/);
});
