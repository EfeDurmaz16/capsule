import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { makeEmulator, makeTarget } from "./ecs.mjs";

const config = JSON.parse(await readFile(new URL("ecs.json", import.meta.url)));

async function fixture(t) {
  const emulator = makeEmulator(config);
  const server = createServer(emulator.handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  return { target: makeTarget(config, endpoint), endpoint, services: emulator.services };
}

test("ECS rejects a pinned task definition containing a different image before create", async (t) => {
  const { endpoint, services } = await fixture(t);
  const image = `example.invalid/api@sha256:${"b".repeat(64)}`;
  await assert.rejects(makeTarget({ ...config, image }, endpoint).create("api", "owner"), /container image/);
  assert.equal(services.size, 0);
});

test("ECS refuses another owner's service and a ready rollout of another revision", async (t) => {
  const { target, services } = await fixture(t);
  await target.create("api", "owner");
  await assert.rejects(target.observe("api", "stranger"), /ownership/);
  services.get("api").deployments[0].taskDefinition = config.taskDefinition.replace(/:1$/, ":2");
  await assert.rejects(target.observe("api", "owner"), /expected service deployment/);
  assert.equal(services.size, 1);
});
