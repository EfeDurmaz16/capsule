import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const example = fileURLToPath(new URL("./reconnect.mjs", import.meta.url));
const id = "c4".repeat(32);
const image = "capsule-emulator:local";
const now = new Date().toISOString();

async function fixture(t, interrupt) {
  const directory = await mkdtemp(join(tmpdir(), "capsule-docker-reconnect-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const containers = new Map();
  let creates = 0;
  let starts = 0;
  let attaches = 0;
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
    if (path === "/containers/create" && req.method === "POST") {
      creates++;
      let body = "";
      for await (const chunk of req) body += chunk;
      const { Labels, Image } = JSON.parse(body);
      if (containers.has(id)) return send(res, 409, { message: "Container already exists." });
      if (Image !== image || !Labels?.capsule_job || !Labels?.capsule_operation) return send(res, 400, { message: "Missing owner or image." });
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
    if (path === "/containers/json" && req.method === "GET") return send(res, 200, [...containers.values()]);
    if (path === `/containers/${id}/json` && req.method === "GET") {
      attaches++;
      const container = containers.get(id);
      if (container) return send(res, 200, { Id: id, Created: now, State: { Status: container.State } });
    }
    return send(res, 404, { message: "Unsupported fixture request." });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const intent = join(directory, "intent.json");
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    DOCKER_CONFIG: directory,
    DOCKER_HOST: `tcp://127.0.0.1:${server.address().port}`
  };
  function run(action, ...options) {
    const child = spawn(process.execPath, [example, action, intent, ...options], { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] });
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
  const first = run("create", "sandbox", image);
  const reply = await Promise.race([accepted.promise, first.closed.then((result) => assert.fail(`Caller exited before acceptance: ${result.stderr}`))]);
  assert.ok(first.child.kill("SIGKILL"));
  assert.equal((await first.closed).signal, "SIGKILL");
  reply.destroy();
  return { run, containers, calls: () => ({ creates, starts, attaches }) };
}

async function expectResume(f, status, expected) {
  const result = await f.run("resume").closed;
  assert.equal(result.code, status, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), expected);
}

test("an accepted create without a start stays unresolved and is never recreated", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t, "create");
  await expectResume(f, 1, { status: "unresolved", reason: "not_running" });
  const duplicateCreate = await f.run("create", "sandbox", image).closed;
  assert.equal(duplicateCreate.code, 1, duplicateCreate.stderr);
  assert.match(duplicateCreate.stderr, /EEXIST/);
  assert.deepEqual(f.calls(), { creates: 1, starts: 0, attaches: 0 });
  assert.equal(f.containers.size, 1);
});

test("an accepted start is recovered by ID and ambiguous owners are never attached", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t, "start");
  await expectResume(f, 0, { status: "recovered", id });
  assert.deepEqual(f.calls(), { creates: 1, starts: 1, attaches: 1 });
  assert.equal(f.containers.size, 1);

  const duplicate = "d5".repeat(32);
  f.containers.set(duplicate, { ...f.containers.get(id), Id: duplicate });
  await expectResume(f, 1, { status: "unresolved", reason: "multiple_matches" });
  f.containers.clear();
  await expectResume(f, 1, { status: "unresolved", reason: "not_observed" });
  assert.deepEqual(f.calls(), { creates: 1, starts: 1, attaches: 1 });
});
