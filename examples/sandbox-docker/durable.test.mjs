import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const example = fileURLToPath(new URL("./durable.mjs", import.meta.url));
const id = "c4".repeat(32);
const image = `capsule-emulator@sha256:${"a".repeat(64)}`;
const now = new Date().toISOString();

async function fixture(t, interrupt) {
  const directory = await mkdtemp(join(tmpdir(), "capsule-docker-reconnect-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const containers = new Map();
  let creates = 0;
  let starts = 0;
  let inspections = 0;
  let engine = "engine-a";
  const accepted = Promise.withResolvers();
  function send(res, status, body) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname.replace(/^\/v1\.\d+(?=\/)/, "");
    if (path === "/_ping" && (req.method === "HEAD" || req.method === "GET")) {
      res.writeHead(200, { "API-Version": "1.47", OSType: "linux" });
      return res.end(req.method === "GET" ? "OK" : "");
    }
    if (path === "/version" && req.method === "GET") {
      return send(res, 200, { Version: "27.5.1", ApiVersion: "1.47", Os: "linux", Arch: "amd64" });
    }
    if (path === "/info" && req.method === "GET") return send(res, 200, { ID: engine });
    if (path === "/containers/create" && req.method === "POST") {
      creates++;
      let body = "";
      for await (const chunk of req) body += chunk;
      const { Labels, Image } = JSON.parse(body);
      if (containers.has(id)) return send(res, 409, { message: "Container already exists." });
      if (Image !== image || !Labels?.capsule_sandbox_owner) return send(res, 400, { message: "Missing owner or image." });
      containers.set(id, { Id: id, Image, Labels, State: "created", Created: 1, Names: ["/sandbox"] });
      if (interrupt === "create") return accepted.resolve(res);
      return send(res, 201, { Id: id, Warnings: [] });
    }
    if (path === `/containers/${id}/start` && req.method === "POST") {
      starts++;
      containers.get(id).State = "running";
      if (interrupt === "start") return accepted.resolve(res);
      return res.writeHead(204).end();
    }
    if (path === "/containers/json" && req.method === "GET") {
      const filters = JSON.parse(url.searchParams.get("filters"));
      const [owner] = Object.keys(filters.label);
      const matching = [...containers.values()].filter((container) => owner === `capsule_sandbox_owner=${container.Labels.capsule_sandbox_owner}`);
      return send(res, 200, matching);
    }
    if (path === `/containers/${id}/json` && req.method === "GET") {
      inspections++;
      const container = containers.get(id);
      if (container) {
        return send(res, 200, {
          Id: id,
          Name: container.Names[0],
          Created: now,
          State: { Status: container.State },
          Config: { Labels: container.Labels, Image: container.Image }
        });
      }
    }
    return send(res, 404, { message: "Unsupported fixture request." });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const state = join(directory, "operations.sqlite");
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    DOCKER_CONFIG: directory,
    DOCKER_HOST: `tcp://127.0.0.1:${server.address().port}`
  };
  function run(pinnedImage = image) {
    const child = spawn(process.execPath, [example, state, "sandbox-release-1", "sandbox", pinnedImage], {
      cwd: directory,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (data) => (stdout += data));
    child.stderr.setEncoding("utf8").on("data", (data) => (stderr += data));
    const closed = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }));
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
    return { child, closed };
  }
  const first = run();
  const reply = await Promise.race([accepted.promise, first.closed.then((result) => assert.fail(`Caller exited before acceptance: ${result.stderr}`))]);
  assert.ok(first.child.kill("SIGKILL"));
  assert.equal((await first.closed).signal, "SIGKILL");
  reply.destroy();
  return { run, containers, moveEngine: () => (engine = "engine-b"), calls: () => ({ creates, starts, inspections }) };
}

async function expectUnknown(run) {
  const result = await run().closed;
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout, "");
  const error = JSON.parse(result.stderr.trimEnd().split("\n").at(-1));
  assert.equal(error.code, "CAPSULE_OPERATION_OUTCOME_UNKNOWN");
}

test("a lost create reply stays unresolved without a second create or start", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t, "create");
  await expectUnknown(f.run);
  assert.deepEqual(f.calls(), { creates: 1, starts: 0, inspections: 1 });
  assert.equal(f.containers.size, 1);
});

test("a lost start reply recovers the owned ID and fails closed on ambiguity or drift", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t, "start");
  const recovered = await f.run().closed;
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.deepEqual(JSON.parse(recovered.stdout), { id, provider: "docker", createdAt: now, metadata: { image, name: "sandbox", exposedPorts: [] } });
  assert.equal(f.containers.size, 1);

  const other = "d5".repeat(32);
  f.containers.set(other, { ...f.containers.get(id), Id: other });
  await expectUnknown(f.run);
  f.containers.delete(other);
  f.containers.get(id).Image = `capsule-emulator@sha256:${"b".repeat(64)}`;
  await expectUnknown(f.run);
  f.containers.clear();
  await expectUnknown(f.run);

  const changedImage = await f.run(`capsule-emulator@sha256:${"b".repeat(64)}`).closed;
  assert.equal(changedImage.code, 1);
  assert.match(changedImage.stderr, /key is already bound/);
  f.moveEngine();
  const changedEngine = await f.run().closed;
  assert.equal(changedEngine.code, 1);
  assert.match(changedEngine.stderr, /key is already bound/);
  assert.deepEqual(f.calls(), { creates: 1, starts: 1, inspections: 2 });
});
