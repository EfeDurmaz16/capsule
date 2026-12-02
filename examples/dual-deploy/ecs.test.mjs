import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Capsule } from "@capsule-sdk/core";
import { makeAdapter, makeEmulator } from "./ecs.mjs";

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
  const dir = await mkdtemp(join(tmpdir(), "capsule-ecs-deploy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const adapter = makeAdapter(config, `http://127.0.0.1:${server.address().port}`);
  const capsule = new Capsule({ adapter, deploymentStatePath: join(dir, "state.sqlite") });
  return { deploy: (image = config.image) => capsule.service.deploy({ name: "api", image, idempotencyKey: "test-deploy" }), services: emulator.services };
}

test("ECS rejects a pinned task definition containing a different image before create", async (t) => {
  const { deploy, services } = await fixture(t);
  await assert.rejects(deploy(`example.invalid/api@sha256:${"b".repeat(64)}`), /container image/);
  assert.equal(services.size, 0);
});

test("ECS refuses another owner's service and a ready rollout of another revision", async (t) => {
  const { deploy, services } = await fixture(t);
  await deploy();
  const service = services.get("api");
  service.deployments[0].taskDefinition = config.taskDefinition.replace(/:1$/, ":2");
  await assert.rejects(deploy(), /expected service deployment/);
  service.deployments[0].taskDefinition = config.taskDefinition;
  const expectedArn = service.serviceArn;
  service.serviceArn = expectedArn.replace(/api$/, "unrelated");
  await assert.rejects(deploy(), /ownership/);
  service.serviceArn = expectedArn;
  service.tags.find((tag) => tag.key === "capsule_deploy_owner").value = "stranger";
  await assert.rejects(deploy(), /ownership/);
  assert.equal(services.size, 1);
});
