import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { Capsule } from "@capsule-sdk/core";
import { docker } from "@capsule-sdk/docker";
import { Effect, Exit } from "effect";
import { runSandbox } from "./run-sandbox.ts";

const capsule = new Capsule({
  adapter: docker({ pull: "never" }),
  policy: { network: { mode: "none" }, limits: { timeoutMs: 30_000 } }
});
const prefix = `capsule-effect-${randomUUID().slice(0, 8)}`;
const image = "node:22";

function assertRemoved(name: string) {
  const remaining = execFileSync("docker", ["ps", "-aq", "--filter", `name=^/${name}$`], { encoding: "utf8" });
  assert.equal(remaining.trim(), "", `Container ${name} still exists`);
}

const normalName = `${prefix}-normal`;
const normalRequest = new Request("http://localhost/run");
const normal = await Effect.runPromise(runSandbox(capsule, { image, name: normalName }, ["echo", "hello from Capsule"]), {
  signal: normalRequest.signal
});
assert.equal(normal.exitCode, 0);
assert.equal(normal.stdout.trim(), "hello from Capsule");
assertRemoved(normalName);
console.log("Command succeeded and its sandbox was removed.");

const cancelledName = `${prefix}-cancelled`;
const controller = new AbortController();
const request = new Request("http://localhost/run", { signal: controller.signal });
const interrupted = Effect.runPromiseExit(runSandbox(capsule, { image, name: cancelledName }, ["sh", "-c", "touch /workspace/started && exec sleep 25"]), {
  signal: request.signal
});

async function waitForCommand() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      execFileSync("docker", ["exec", cancelledName, "test", "-f", "/workspace/started"], { stdio: "ignore" });
      return;
    } catch {
      await setTimeout(100);
    }
  }
  throw new Error("The command did not start before the smoke test deadline.");
}

try {
  await waitForCommand();
} finally {
  controller.abort();
  await interrupted;
}
const exit = await interrupted;
assert.ok(Exit.hasInterrupts(exit), "Request abort should interrupt the fiber");
assert.ok(!Exit.hasDies(exit), "The cleanup finalizer should succeed");
assertRemoved(cancelledName);
console.log("Request abort interrupted the running command and its sandbox was removed before the fiber settled.");
