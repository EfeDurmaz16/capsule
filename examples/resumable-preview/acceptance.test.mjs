import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const example = import.meta.dirname;
const host = "127.0.0.1";
const requiredPrograms = ["initdb", "pg_ctl", "psql", "bun"];
const missing = requiredPrograms.filter((program) => spawnSync(program, ["--version"], { stdio: "ignore" }).status !== 0);
const skip = missing.length ? `Install ${missing.join(", ")} for end-to-end acceptance.` : process.getuid?.() === 0 && "initdb requires an unprivileged user.";

async function port() {
  const listener = createServer();
  listener.listen(0, host);
  await once(listener, "listening");
  const number = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  return number;
}

// A fresh process for every invocation. Only the provider endpoints and test identity are injected.
const invoke = `
  import { CloudRunClient } from "@capsule-sdk/cloud-run";
  import { createNeonResource } from "./neon.mjs";
  import { createServiceResource } from "./service.mjs";
  import { main } from "./run.mjs";
  await main(process.argv.slice(1), config => {
    const origin = process.env.FIXTURE_CONTROL;
    const neon = createNeonResource(config, { apiKey: "fixture", baseUrl: origin + "/neon" });
    const client = new CloudRunClient({ projectId: config.gcpProject, location: config.location, accessToken: "fixture", baseUrl: origin + "/gcp" });
    const service = createServiceResource(config, {
      client, getIdToken: async () => "fixture-invoker",
      fetch: (url, options) => {
        if (new URL(url).origin !== "https://preview-123.run.app") throw new Error("Unexpected service origin");
        return fetch(new URL(new URL(url).pathname, process.env.FIXTURE_APP), options);
      }
    });
    return { neon, service };
  });
`;

test("apply survives lost create replies from both providers and verifies the exact serving revision", { skip, timeout: 90_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preview-accept-"));
  let app,
    control,
    pgStarted = false;
  t.after(async () => {
    app?.kill();
    control?.closeAllConnections();
    control?.close();
    try {
      if (pgStarted) execFileSync("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  const pgPort = await port();
  const password = randomBytes(18).toString("hex");
  const data = join(dir, "pg");
  await writeFile(join(dir, "password"), password, { mode: 0o600 });
  execFileSync("initdb", ["-D", data, "-U", "fixture", "--auth-local=trust", "--auth-host=scram-sha-256", "--pwfile=" + join(dir, "password")], {
    stdio: "pipe"
  });
  execFileSync("pg_ctl", ["-D", data, "-l", join(dir, "pg.log"), "-o", `-h ${host} -p ${pgPort} -c unix_socket_directories=''`, "-w", "start"]);
  pgStarted = true;
  const env = { PATH: process.env.PATH, HOME: dir };
  const pg = (query) =>
    execFileSync("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-h", host, "-p", String(pgPort), "-U", "fixture", "-d", "postgres", "-c", query], {
      env: { ...env, PGPASSWORD: password },
      stdio: "pipe"
    });
  const appPort = await port();
  const appOrigin = `http://${host}:${appPort}`;
  const branchId = "br-acceptance";
  const uri = `postgresql://fixture:${password}@${host}:${pgPort}/preview`;
  const config = {
    neonProject: "test-project",
    neonParent: "br-parent",
    neonDatabase: "preview",
    neonRole: "fixture",
    gcpProject: "test-project",
    location: "us-central1",
    image: "us-central1-docker.pkg.dev/test-project/demo/api@sha256:" + "a".repeat(64),
    serviceAccount: "preview@test-project.iam.gserviceaccount.com"
  };
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify(config));
  const mutations = [];
  let branch, service, child, fixtureError;
  let hiddenServiceReads = 0;
  control = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const path = url.pathname;
      const json = (value, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      const body = [];
      for await (const part of req) body.push(part);
      const payload = body.length ? JSON.parse(Buffer.concat(body).toString()) : null;
      assert.equal(req.headers.authorization, "Bearer fixture");
      if (req.method !== "GET") mutations.push(req.method + " " + path);
      if (path === "/neon/projects/test-project/branches") {
        if (req.method === "GET") return json({ branches: branch ? [branch] : [] });
        assert.equal(req.method, "POST");
        assert.equal(branch, undefined, "duplicate branch create");
        pg("CREATE DATABASE preview");
        pg(`ALTER DATABASE preview SET "neon.branch_id" TO '${branchId}'`);
        branch = { ...payload.branch, id: branchId, project_id: config.neonProject, protected: false, default: false };
        assert.ok(child.kill("SIGKILL"));
        res.destroy();
        return;
      }
      if (path === "/neon/projects/test-project/branches/" + branchId) {
        if (!branch) return json({ message: "not found" }, 404);
        if (req.method === "GET") return json({ branch });
        assert.equal(req.method, "DELETE");
        assert.equal(service, undefined, "delete the consumer before its database");
        pg("DROP DATABASE preview WITH (FORCE)");
        branch = undefined;
        res.writeHead(204).end();
        return;
      }
      if (path === "/neon/projects/test-project/connection_uri") {
        assert.ok(branch);
        assert.equal(url.searchParams.get("branch_id"), branchId);
        return json({ uri });
      }
      const services = `projects/${config.gcpProject}/locations/${config.location}/services`;
      if (path === "/gcp/" + services && req.method === "POST") {
        assert.equal(service, undefined, "duplicate service create");
        const name = services + "/" + url.searchParams.get("serviceId");
        const revision = name.split("/").pop() + "-00001";
        service = {
          ...payload,
          name,
          uid: "fixture-service-uid",
          etag: "fixture-etag",
          uri: "https://preview-123.run.app",
          terminalCondition: { state: "CONDITION_SUCCEEDED" },
          latestCreatedRevision: revision,
          latestReadyRevision: revision
        };
        const dbEnv = payload.template.containers[0].env.find((entry) => entry.name === "DATABASE_URL");
        assert.equal(dbEnv?.value, uri);
        app = spawn("bun", ["app/server.mjs"], {
          cwd: example,
          env: { ...env, PORT: String(appPort), DATABASE_URL: dbEnv.value, K_REVISION: revision },
          stdio: "ignore"
        });
        for (let n = 0; n < 100; n++) {
          if ((await fetch(appOrigin + "/healthz").catch(() => null))?.ok) break;
          await delay(50);
        }
        hiddenServiceReads = 1;
        assert.ok(child.kill("SIGKILL"));
        res.destroy();
        return;
      }
      if (path.startsWith("/gcp/" + services + "/")) {
        if (!service) return json({ error: { message: "not found", code: 404 } }, 404);
        assert.equal(path, "/gcp/" + service.name);
        if (req.method === "GET") {
          if (hiddenServiceReads > 0) {
            hiddenServiceReads--;
            return json({ error: { message: "not yet visible", code: 404 } }, 404);
          }
          return json(service);
        }
        assert.equal(req.method, "DELETE");
        assert.equal(url.searchParams.get("etag"), service.etag);
        app.kill();
        service = undefined;
        return json({ name: "operations/delete", done: true });
      }
      assert.fail(`Unexpected fixture request ${req.method} ${path}`);
    } catch (error) {
      fixtureError ??= error;
      res.writeHead(500).end("{}");
    }
  });
  control.listen(0, host);
  await once(control, "listening");
  const origin = `http://${host}:${control.address().port}`;
  async function run(action, expectFailure = false) {
    child = spawn(process.execPath, ["--input-type=module", "-e", invoke, action, configPath, join(dir, "state.sqlite")], {
      cwd: example,
      env: { ...env, FIXTURE_CONTROL: origin, FIXTURE_APP: appOrigin },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const [code, signal] = await once(child, "close");
    if (fixtureError) throw fixtureError;
    if (expectFailure === "crash") {
      assert.equal(signal, "SIGKILL", stderr);
      return;
    }
    if (expectFailure) {
      assert.notEqual(code, 0);
      assert.equal(signal, null);
      if (expectFailure instanceof RegExp) assert.match(stderr, expectFailure);
      return;
    }
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout);
  }
  await run("apply", "crash");
  assert.ok(branch);
  assert.equal(service, undefined);
  const pending = await run("plan");
  assert.deepEqual(pending.resources.neon, { phase: "creating", id: null });
  await run("apply", "crash");
  assert.ok(service, "Cloud Run accepted the service before the caller died");
  const servicePending = await run("plan");
  assert.equal(servicePending.owner, pending.owner);
  assert.deepEqual(servicePending.resources.neon, { phase: "ready", id: branchId });
  assert.deepEqual(servicePending.resources.service, { phase: "creating", id: null });
  const createdUid = service.uid;
  const createdRevision = service.latestReadyRevision;
  const created = [...mutations];
  assert.deepEqual(created, [
    "POST /neon/projects/test-project/branches",
    "POST /gcp/projects/test-project/locations/us-central1/services"
  ]);
  await run("apply", /service: recorded creating resource not visible/);
  assert.deepEqual((await run("plan")).resources, servicePending.resources);
  assert.deepEqual(mutations, created, "an ambiguous read must never trigger another create");
  const applied = await run("apply");
  assert.equal(applied.owner, pending.owner);
  assert.ok(service);
  assert.equal(applied.resources.neon.id, branchId);
  const health = await fetch(appOrigin + "/healthz");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { database: "ok", branchId, revision: service.latestReadyRevision });
  assert.equal(applied.resources.service.id, createdUid);
  assert.deepEqual(applied.health, { url: service.uri, branchId, revision: createdRevision });
  assert.equal((await run("apply")).status, "unchanged");
  assert.deepEqual(mutations, created);
  const owner = service.labels["capsule-owner"];
  service.labels["capsule-owner"] = "foreign-owner";
  await run("destroy", true);
  assert.deepEqual(mutations, created);
  service.labels["capsule-owner"] = owner;
  const name = branch.name;
  branch.name = "renamed-outside-capsule";
  await run("destroy", true);
  assert.equal(service, undefined);
  assert.equal(branch.name, "renamed-outside-capsule");
  assert.equal(mutations.length, 3);
  branch.name = name;
  assert.equal((await run("destroy")).status, "destroyed");
  assert.equal(branch, undefined);
  assert.equal(service, undefined);
  assert.equal(mutations.length, 4);
  assert.equal((await run("destroy")).remainingOwnedResources, 0);
  assert.equal(mutations.length, 4, "repeated destroy must not mutate providers");
});
