import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Capsule } from "@capsule-sdk/core";
import { loadConfig } from "./config.mjs";
import { createDeployBackend } from "./deploy-backend.mjs";

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

for (const provider of ["cloud-run", "ecs"]) {
  test(`${provider}: an HTTP client disconnect leaves one persistent deployment`, { timeout: 30_000 }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "capsule-deploy-backend-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const { config, binding } = loadConfig(fileURLToPath(new URL(`./${provider}.json`, import.meta.url)));
    const emulator = binding.makeEmulator(config);
    const origin = await listen(t, createServer(emulator.handle));
    const accepted = Promise.withResolvers();
    const releaseReply = Promise.withResolvers();
    t.after(releaseReply.resolve);
    let creates = 0;

    const endpoint = await listen(
      t,
      createServer((incoming, outgoing) => {
        const isCreate =
          incoming.method === "POST" &&
          (incoming.headers["x-amz-target"]?.endsWith(".CreateService") || new URL(incoming.url, origin).pathname.endsWith("/services"));
        if (isCreate) creates++;
        const upstream = request(origin, { path: incoming.url, method: incoming.method, headers: incoming.headers }, async (reply) => {
          if (isCreate && creates === 1 && reply.statusCode >= 200 && reply.statusCode < 300) {
            accepted.resolve();
            await releaseReply.promise;
          }
          if (!outgoing.destroyed) {
            outgoing.writeHead(reply.statusCode, reply.headers);
            reply.pipe(outgoing);
          } else reply.resume();
        });
        upstream.on("error", (error) => outgoing.destroy(error));
        incoming.pipe(upstream);
      })
    );

    const capsule = new Capsule({ adapter: binding.makeAdapter(config, endpoint), deploymentStatePath: join(directory, "state.sqlite") });
    const firstWork = Promise.withResolvers();
    const server = createDeployBackend((idempotencyKey) => {
      const work = capsule.service.deploy({ name: "api", image: config.image, idempotencyKey });
      firstWork.resolve({ work });
      return work;
    });
    const disconnected = Promise.withResolvers();
    server.once("request", (_incoming, outgoing) => outgoing.once("close", () => disconnected.resolve(outgoing.writableFinished)));
    const backend = await listen(t, server);
    const url = `${backend}/deploy`;
    const headers = { "idempotency-key": "api-release-1" };
    const client = request(url, { method: "POST", headers });
    client.on("error", () => {});
    t.after(() => client.destroy());
    client.end();

    await accepted.promise;
    assert.equal(emulator.services.size, 1);
    const [created] = emulator.services.values();
    const serviceId = created.serviceArn ?? created.name;
    const revision = created.taskDefinition ?? created.latestReadyRevision;
    client.destroy();
    assert.equal(await disconnected.promise, false, "The client disconnected before receiving a response");
    releaseReply.resolve();

    const { work } = await firstWork.promise;
    const first = await work;
    assert.equal(first.status, "ready", "The original backend operation completed after disconnect");
    assert.equal(first.id, serviceId);
    assert.equal(first.metadata.revision, revision);
    const replay = await fetch(url, { method: "POST", headers });
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { serviceId, revision, status: "ready" });
    assert.equal(creates, 1);
    assert.equal(emulator.services.size, 1);
  });
}
