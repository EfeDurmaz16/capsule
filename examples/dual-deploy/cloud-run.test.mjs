import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import config from "./cloud-run.json" with { type: "json" };
import { makeEmulator, makeTarget } from "./cloud-run.mjs";

test("Cloud Run resumes only the owned image and its serving revision", async (t) => {
  const name = "example-api";
  const owner = "example-owner";
  const emulator = makeEmulator(config);
  const server = createServer(emulator.handle).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const target = makeTarget(config, `http://127.0.0.1:${server.address().port}`);

  assert.equal(await target.observe(name, owner), null);
  await target.create(name, owner);
  assert.equal((await target.observe(name, owner)).status, "ready");
  await assert.rejects(() => target.observe(name, "another-owner"), /owner/);

  const service = emulator.services.get(name);
  service.trafficStatuses[0].revision = "previous-revision";
  assert.equal((await target.observe(name, owner)).status, "pending");
  service.trafficStatuses[0].revision = service.latestReadyRevision;
  service.latestCreatedRevision = "new-unready-revision";
  assert.equal((await target.observe(name, owner)).status, "pending");

  service.template.containers[0].image = "another-image";
  await assert.rejects(() => target.observe(name, owner), /image/);
});
