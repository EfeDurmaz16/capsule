import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const example = fileURLToPath(new URL(".", import.meta.url));

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, provider, interrupt, launch = ({ file, state, endpoint }) => ({ args: [join(example, "deploy.mjs"), file, state, endpoint] })) {
  const directory = await mkdtemp(join(tmpdir(), "capsule-dual-deploy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(example, `${provider}.json`);
  const config = JSON.parse(await readFile(file, "utf8"));
  const { makeEmulator } = await import(`./${provider}.mjs`);
  const emulator = makeEmulator(config);
  const backend = await listen(t, emulator.handle);
  const accepted = Promise.withResolvers();
  let creates = 0;

  // The provider commits normally. On the interrupted run the proxy discards
  // its first successful create response before writing any bytes to the CLI.
  const endpoint = await listen(t, (incoming, outgoing) => {
    const isCreate =
      incoming.method === "POST" &&
      (incoming.headers["x-amz-target"]?.endsWith(".CreateService") || new URL(incoming.url, backend).pathname.endsWith("/services"));
    if (isCreate) creates++;
    const upstream = request(
      backend,
      {
        path: incoming.url,
        method: incoming.method,
        headers: incoming.headers
      },
      (reply) => {
        if (interrupt && isCreate && creates === 1 && reply.statusCode >= 200 && reply.statusCode < 300) {
          reply.on("end", accepted.resolve);
          reply.resume();
          return;
        }
        outgoing.writeHead(reply.statusCode, reply.headers);
        reply.pipe(outgoing);
      }
    );
    upstream.on("error", (error) => outgoing.destroy(error));
    incoming.pipe(upstream);
  });
  const { args, env } = launch({ config, file, state: join(directory, "state.sqlite"), endpoint });
  function run() {
    const child = spawn(process.execPath, args, { env, cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (data) => {
      stdout += data;
    });
    child.stderr.setEncoding("utf8").on("data", (data) => {
      stderr += data;
    });
    const closed = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }));
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
    return { child, closed };
  }
  return { run, accepted: accepted.promise, services: emulator.services, creates: () => creates };
}

async function ready(run) {
  const result = await run().closed;
  assert.equal(result.code, 0, result.stderr);
  const deployment = JSON.parse(result.stdout);
  assert.equal(deployment.status, "ready");
  assert.ok(deployment.serviceId);
  assert.ok(deployment.revision);
  return deployment;
}

async function interruptAfterCreate(f) {
  const first = f.run();
  await Promise.race([f.accepted, first.closed.then((result) => assert.fail(`CLI exited before create: ${result.stderr}`))]);
  assert.equal(f.services.size, 1);
  assert.ok(first.child.kill("SIGKILL"));
  assert.equal((await first.closed).signal, "SIGKILL");
}

for (const provider of ["cloud-run", "ecs"]) {
  test(`${provider}: initial deploy and replay return one ready service`, { timeout: 30000 }, async (t) => {
    const f = await fixture(t, provider, false);
    const initial = await ready(f.run);
    assert.deepEqual(await ready(f.run), initial);
    assert.equal(f.services.size, 1);
    assert.equal(f.creates(), 1);
  });

  test(`${provider}: same command recovers a create whose reply was lost`, { timeout: 30000 }, async (t) => {
    const f = await fixture(t, provider, true);
    await interruptAfterCreate(f);
    const keys = [...f.services.keys()];
    const original = f.services.get(keys[0]);
    const serviceId = provider === "ecs" ? original.serviceArn : original.name;
    const revision = provider === "ecs" ? original.taskDefinition : original.latestReadyRevision;
    const recovered = await ready(f.run);
    assert.deepEqual(recovered, { serviceId, revision, status: "ready" });
    assert.deepEqual(await ready(f.run), recovered);
    assert.deepEqual([...f.services.keys()], keys);
    assert.equal(f.creates(), 1);
  });

  test(`${provider}: missing service after an ambiguous create never triggers a second create`, { timeout: 30000 }, async (t) => {
    const f = await fixture(t, provider, true);
    await interruptAfterCreate(f);
    f.services.clear();
    const result = await f.run().closed;
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /Deployment is unresolved/);
    assert.equal(f.creates(), 1);
    assert.equal(f.services.size, 0);
  });
}

test("capsule service deploy: a second ECS CLI process recovers the first create", { timeout: 30000 }, async (t) => {
  const cli = fileURLToPath(new URL("../../packages/cli/dist/index.js", import.meta.url));
  const f = await fixture(t, "ecs", true, ({ config, state, endpoint }) => ({
    args: [
      cli,
      "service",
      "deploy",
      "--adapter",
      "ecs",
      "--region",
      config.region,
      "--cluster",
      config.cluster,
      "--task-definition",
      config.taskDefinition,
      "--container-name",
      config.containerName,
      "--subnet",
      config.subnets[0],
      "--name",
      "api",
      "--image",
      config.image,
      "--deployment-state",
      state,
      "--idempotency-key",
      "api-release-1",
      "--json"
    ],
    env: {
      AWS_ENDPOINT_URL_ECS: endpoint,
      AWS_ACCESS_KEY_ID: "CAPSULEFIXTURE",
      AWS_SECRET_ACCESS_KEY: "local-fixture-only",
      AWS_EC2_METADATA_DISABLED: "true",
      AWS_MAX_ATTEMPTS: "1"
    }
  }));
  await interruptAfterCreate(f);
  const [service] = f.services.values();
  const recovered = await f.run().closed;
  assert.equal(recovered.code, 0, recovered.stderr);
  const deployment = JSON.parse(recovered.stdout);
  assert.equal(deployment.status, "ready");
  assert.equal(deployment.id, service.serviceArn);
  assert.equal(deployment.metadata.revision, service.taskDefinition);
  assert.equal(f.services.size, 1);
  assert.equal(f.creates(), 1);
  assert.doesNotMatch(recovered.stdout + recovered.stderr, /CAPSULEFIXTURE|local-fixture-only/);

  f.services.clear();
  const unresolved = await f.run().closed;
  assert.equal(unresolved.code, 1, unresolved.stderr);
  assert.equal(unresolved.stdout, "");
  // Node 22 can print the SQLite ExperimentalWarning before the JSON failure.
  const error = JSON.parse(unresolved.stderr.trimEnd().split("\n").at(-1));
  assert.match(error.message, /Deployment is unresolved/);
  assert.equal(f.creates(), 1);
});
