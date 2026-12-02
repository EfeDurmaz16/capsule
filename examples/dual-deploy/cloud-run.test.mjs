import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Capsule } from "@capsule-sdk/core";
import config from "./cloud-run.json" with { type: "json" };
import { makeEmulator, makeAdapter } from "./cloud-run.mjs";

test("Cloud Run resumes only the owned image and its serving revision", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-cloud-run-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const emulator = makeEmulator(config);
  const server = createServer(emulator.handle).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const capsule = new Capsule({
    adapter: makeAdapter(config, `http://127.0.0.1:${server.address().port}`),
    deploymentStatePath: join(dir, "deploy.sqlite")
  });
  const name = "example-api";
  const deploy = () => capsule.service.deploy({ name, image: config.image, idempotencyKey: "publish-api" });
  const result = await deploy();
  const service = emulator.services.get(name);
  assert.equal(result.status, "ready");
  assert.equal(result.id, service.name);
  assert.equal(result.metadata.revision, service.latestReadyRevision);

  const revision = service.latestReadyRevision;
  service.latestReadyRevision = `${service.name}/revisions/${revision}`;
  assert.equal((await deploy()).status, "ready");
  service.trafficStatuses[0].revision = `${service.name}-other/revisions/${revision}`;
  await assert.rejects(deploy, /outside/i);
  service.trafficStatuses[0].revision = "previous-revision";
  assert.equal((await deploy()).status, "deploying");
  service.trafficStatuses[0].revision = revision;
  service.latestCreatedRevision = "new-unready-revision";
  assert.equal((await deploy()).status, "deploying");
  service.latestCreatedRevision = service.latestReadyRevision = service.trafficStatuses[0].revision = `${name}-another-rollout`;
  await assert.rejects(deploy, /different revision/i);
  service.latestCreatedRevision = service.latestReadyRevision = service.trafficStatuses[0].revision = revision;
  service.template.containers[0].image = "another-image";
  await assert.rejects(deploy, /image/i);
  service.template.containers[0].image = config.image;
  service.labels["capsule-owner"] = "another-owner";
  await assert.rejects(deploy, /owner/i);
  assert.equal(emulator.services.size, 1);
});
