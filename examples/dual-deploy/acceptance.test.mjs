import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const example = fileURLToPath(new URL(".", import.meta.url));
const cli = process.env.CAPSULE_TEST_CLI ?? fileURLToPath(new URL("../../packages/cli/dist/index.js", import.meta.url));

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
  let observations = 0;
  let missedObservation = false;
  let hideNextObservation = false;

  // The provider commits normally. On the interrupted run the proxy discards
  // its first successful create response before writing any bytes to the CLI.
  const endpoint = await listen(t, (incoming, outgoing) => {
    const isCreate =
      incoming.method === "POST" &&
      (incoming.headers["x-amz-target"]?.endsWith(".CreateService") || new URL(incoming.url, backend).pathname.endsWith("/services"));
    if (isCreate) creates++;
    const url = new URL(incoming.url, backend);
    const isObservation =
      (incoming.method === "GET" && url.pathname.includes("/services/")) ||
      (incoming.method === "POST" && incoming.headers["x-amz-target"]?.endsWith(".DescribeServices"));
    if (isObservation) {
      observations++;
      if (hideNextObservation) {
        hideNextObservation = false;
        missedObservation = true;
        incoming.resume();
        if (provider === "cloud-run") {
          outgoing.writeHead(404, { "content-type": "application/json" });
          outgoing.end(JSON.stringify({ error: { code: 404, message: "Service is not visible yet." } }));
        } else {
          outgoing.writeHead(200, { "content-type": "application/x-amz-json-1.1" });
          outgoing.end(JSON.stringify({ services: [], failures: [{ reason: "MISSING" }] }));
        }
        return;
      }
    }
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
  const { args, env } = await launch({ config, directory, file, state: join(directory, "state.sqlite"), endpoint });
  function run(name) {
    const command = name === undefined ? args : args.with(args.indexOf("--name") + 1, name);
    const child = spawn(process.execPath, command, { env, cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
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
  return {
    run,
    accepted: accepted.promise,
    services: emulator.services,
    creates: () => creates,
    observations: () => observations,
    missedObservation: () => missedObservation,
    hideOnce: () => {
      hideNextObservation = true;
    }
  };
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

function ecsCli({ config, state, endpoint }) {
  return {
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
  };
}

test("capsule service deploy: a second ECS CLI process recovers the first create", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, "ecs", true, ecsCli);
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

function cloudRunCli(t, onTokenExchange = () => {}) {
  return async ({ config, directory, state, endpoint }) => {
    const tokenServer = await listen(t, async (req, res) => {
      if (req.method !== "POST" || req.url !== "/token") {
        res.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      if (new URLSearchParams(body).get("subject_token") !== "capsule-fixture-subject") {
        res.writeHead(400).end();
        return;
      }
      onTokenExchange();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: "emulator-token", token_type: "Bearer", expires_in: 3600 }));
    });
    const credentials = join(directory, "adc.json");
    const subject = join(directory, "subject-token");
    await writeFile(subject, "capsule-fixture-subject", { mode: 0o600 });
    await writeFile(
      credentials,
      JSON.stringify({
        type: "external_account",
        audience: "//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/fixture/providers/local",
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        token_url: `${tokenServer}/token`,
        credential_source: { file: subject }
      }),
      { mode: 0o600 }
    );
    return {
      args: [
        "--import",
        join(example, "cloud-run-cli-transport.mjs"),
        cli,
        "service",
        "deploy",
        "--adapter",
        "cloud-run",
        "--project-id",
        config.projectId,
        "--location",
        config.location,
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
        CAPSULE_TEST_CLOUD_RUN_ORIGIN: endpoint,
        CAPSULE_TEST_CLOUD_RUN_TOKEN_ORIGIN: tokenServer,
        GOOGLE_APPLICATION_CREDENTIALS: credentials,
        GOOGLE_CLOUD_PROJECT: config.projectId,
        HOME: directory
      }
    };
  };
}

test("capsule service deploy: a second Cloud Run CLI process recovers the first create", { timeout: 30000 }, async (t) => {
  let tokenExchanges = 0;
  const f = await fixture(
    t,
    "cloud-run",
    true,
    cloudRunCli(t, () => {
      tokenExchanges++;
    })
  );
  await interruptAfterCreate(f);
  const [service] = f.services.values();
  const recovered = await f.run().closed;
  assert.equal(recovered.code, 0, recovered.stderr);
  const deployment = JSON.parse(recovered.stdout);
  assert.equal(deployment.status, "ready");
  assert.equal(deployment.id, service.name);
  assert.equal(deployment.metadata.revision, service.latestReadyRevision);
  assert.equal(f.services.size, 1);
  assert.equal(f.creates(), 1);
  assert.equal(tokenExchanges, 2);
  assert.doesNotMatch(recovered.stdout + recovered.stderr, /capsule-fixture-subject|emulator-token/);
});

for (const provider of ["cloud-run", "ecs"]) {
  test(`capsule service deploy: ${provider} rejects changed intent and recovers a late-visible create`, { timeout: 30000 }, async (t) => {
    const f = await fixture(t, provider, true, provider === "cloud-run" ? cloudRunCli(t) : ecsCli);
    await interruptAfterCreate(f);
    const [service] = f.services.values();
    const id = provider === "ecs" ? service.serviceArn : service.name;
    const revision = provider === "ecs" ? service.taskDefinition : service.latestReadyRevision;

    assert.equal(f.observations(), 0);
    f.hideOnce();
    const changed = await f.run("different-api").closed;
    assert.equal(changed.code, 1, changed.stderr);
    assert.equal(changed.stdout, "");
    const error = JSON.parse(changed.stderr.trimEnd().split("\n").at(-1));
    assert.match(error.message, /Deployment key is already bound to another specification or provider target/);
    assert.equal(f.observations(), 0);
    assert.equal(f.creates(), 1);

    const recovered = await f.run().closed;
    assert.equal(recovered.code, 0, recovered.stderr);
    const deployment = JSON.parse(recovered.stdout);
    assert.equal(deployment.status, "ready");
    assert.equal(deployment.id, id);
    assert.equal(deployment.metadata.revision, revision);
    assert.equal(f.missedObservation(), true);
    assert.equal(f.observations(), 2);
    assert.equal(f.services.size, 1);
    assert.equal(f.creates(), 1);
  });
}
