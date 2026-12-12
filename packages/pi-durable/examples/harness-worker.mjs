// The model is scripted. Harness, SQLite, coding tools, daemon and sandbox are real.
import { openWorkspace } from "../dist/index.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";

const [{ options, previous, last, direct }] = await once(process, "message");
const start = performance.now();
const ws = direct ? baseline(direct) : await openWorkspace(options);
const { env, sandboxId } = ws;
const openMs = performance.now() - start;
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const registry = createRegistry();
registry.install(CodingTools);
const done = fauxAssistantMessage([fauxText("done")]);
const hash = async () =>
  createHash("sha256")
    .update(getOrThrow(await env.readBinaryFile("proof.txt", ctx)))
    .digest("hex");
const read = (name) => env.readTextFile(name, ctx);

function baseline({ id, command, sandboxId }) {
  const connection = new Connection({ command });
  return { env: new RemoteExecutionEnv({ connection, id, cwd: "/workspace", shellPath: "/bin/bash" }), sandboxId, close: () => connection.close() };
}

async function waitForFile(name) {
  const deadline = performance.now() + 10_000;
  do {
    const result = await read(name);
    if (result.ok && result.value.endsWith("\n")) return result.value.trim();
    await delay(10);
  } while (performance.now() < deadline);
  throw new Error("Missing shell marker: " + name);
}

async function checkStopped(pid) {
  assert.match(pid, /^[1-9][0-9]*$/);
  const status = await read("/proc/" + pid + "/stat");
  if (status.ok) assert.match(status.value, /^\d+ \(.+\) Z /, "Previous command is still running");
  else assert.equal(status.error.code, "not_found");
}

const storage = await openNodeSqliteStorage(join(options.stateDir, "harness.sqlite"));
const harness = await Harness.open(
  storage,
  {
    models,
    registry,
    env: direct
      ? ({ conversationId }) => {
          assert.equal(String(conversationId), options.conversationId);
          return env;
        }
      : ws.environment
  },
  ctx
);
const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
assert.equal(String(root.id), options.conversationId);
const input = () => root.submit({ type: "input", content: "Run fixture" }, ctx);
function call(name, args, id = name) {
  return fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
}
async function resultFor(id) {
  const { items } = await root.entries({}, 20, undefined, ctx);
  const result = items.flatMap((e) => e.model ?? []).find((m) => m.role === "toolResult" && m.toolCallId === id);
  assert.ok(result, "No tool result for " + id);
  return result;
}

async function smoke() {
  faux.setResponses([
    call("write", { path: "proof.txt", content: "draft" }),
    call("edit", { path: "proof.txt", edits: [{ oldText: "draft", newText: options.scope + options.conversationId }] }),
    call("read", { path: "proof.txt" }),
    call("bash", { command: "exit 23" }, "nonzero"),
    done
  ]);
  assert.equal((await (await input()).wait(ctx)).status, "done");
  for (const name of ["write", "edit", "read"]) assert.equal((await resultFor(name)).isError, false);
  assert.equal(getOrThrow(await read("proof.txt")), options.scope + options.conversationId);
  assert.equal((await resultFor("nonzero")).isError, true);
  faux.setResponses([call("bash", { command: "echo $$ > abort.pid; exec sleep 30" }, "cancel")]);
  const cancel = await input();
  const pid = await waitForFile("abort.pid");
  await root.abort(ctx);
  assert.equal((await cancel.wait(ctx)).reason, "aborted");
  await checkStopped(pid);
}

async function recover({ index, submission, digest, pid, envId, sandboxId: expected }) {
  assert.equal(sandboxId, expected, "Sandbox identity changed");
  assert.equal(env.id, envId, "Execution environment identity changed");
  faux.setResponses([done]);
  harness.resume();
  assert.equal((await (await harness.submission(submission, ctx)).wait(ctx)).status, "done");
  const result = await resultFor("shell-" + index);
  assert.equal(result.isError, true);
  assert.match(result.content.map((c) => c.text).join(""), /was interrupted and may have partially run/);
  const actual = await hash();
  assert.equal(actual, digest, "Workspace hash mismatch");
  const effects = getOrThrow(await read("effects.txt"));
  assert.equal(effects, "x".repeat(index), "Missing or repeated side effect");
  await checkStopped(pid);
  process.send({
    event: "verified",
    index,
    sandboxId,
    digest: actual,
    effects: effects.length,
    openMs,
    verifyMs: performance.now() - start,
    cpu: process.cpuUsage(),
    diagnostic: "interrupted"
  });
}

try {
  if (previous) await recover(previous);
  else {
    await smoke();
    process.send({ event: "smoke", sandboxId, openMs });
  }
  if (!last) {
    const index = (previous?.index ?? 0) + 1;
    const marker = "shell-" + index;
    faux.setResponses([call("bash", { command: `printf x >> effects.txt && echo $$ > ${marker} && exec sleep 30` }, marker)]);
    const submission = (await input()).id;
    const pid = await waitForFile(marker);
    process.send({ event: "armed", index, submission, pid, digest: await hash(), sandboxId, envId: env.id });
    // Only the supervisor may terminate this process. Never call close() before SIGKILL.
    await once(process, "disconnect");
  }
} finally {
  await harness.close(ctx);
  await ws.close();
  if (process.connected) process.disconnect();
}
