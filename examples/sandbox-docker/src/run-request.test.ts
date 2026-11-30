import { Capsule, UnknownOutcomeError, UnsupportedCapabilityError } from "@capsule-sdk/core";
import { docker } from "@capsule-sdk/docker";
import { expect, it } from "vitest";
import { runRequest } from "./run-request.js";

const ok = { exitCode: 0, stdout: "", stderr: "" };

function signalGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it("skips sandbox acquisition for an already aborted request", async () => {
  const calls: string[][] = [];
  const capsule = new Capsule({
    adapter: docker({
      checkAvailable: async () => true,
      runner: async (args) => {
        calls.push(args);
        return ok;
      }
    })
  });

  await expect(runRequest(capsule, {}, ["sleep", "60"], AbortSignal.abort())).rejects.toHaveProperty("name", "AbortError");
  expect(calls).toEqual([]);
});

it("does not start exec when a request aborts during creation, and still removes the container", async () => {
  const controller = new AbortController();
  const calls: string[][] = [];
  const capsule = new Capsule({
    adapter: docker({
      checkAvailable: async () => true,
      runner: async (args) => {
        calls.push(args);
        if (args[0] === "start") controller.abort();
        return args[0] === "create" ? { ...ok, stdout: "box-1\n" } : ok;
      }
    })
  });

  await expect(runRequest(capsule, {}, ["sleep", "60"], controller.signal)).rejects.toHaveProperty("name", "AbortError");
  expect(calls.map(([subcommand]) => subcommand)).toEqual(["create", "start", "rm"]);
});

it("aborts the Docker client, reports unknown command outcome, and awaits independent cleanup", async () => {
  const controller = new AbortController();
  const execStarted = signalGate();
  const cleanupStarted = signalGate();
  const cleanupFinished = signalGate();
  const calls: string[][] = [];
  const capsule = new Capsule({
    adapter: docker({
      checkAvailable: async () => true,
      runner: async (args, options) => {
        calls.push(args);
        if (args[0] === "create") return { ...ok, stdout: "box-1\n" };
        if (args[0] === "exec") {
          const signal = options?.signal;
          expect(signal).toBe(controller.signal);
          const aborted = new Promise<never>((_resolve, reject) => {
            signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
          execStarted.release();
          await aborted;
        }
        if (args[0] === "rm") {
          expect(options?.signal).toBeUndefined();
          cleanupStarted.release();
          await cleanupFinished.promise;
        }
        return ok;
      }
    })
  });

  let settled = false;
  const task = runRequest(capsule, {}, ["sleep", "60"], controller.signal)
    .catch((error: unknown) => error)
    .finally(() => {
      settled = true;
    });
  await execStarted.promise;
  controller.abort();
  await cleanupStarted.promise;
  expect(settled).toBe(false);
  expect(calls.at(-1)).toEqual(["rm", "-f", "box-1"]);
  cleanupFinished.release();
  const error = await task;
  expect(error).toBeInstanceOf(UnknownOutcomeError);
  expect(error).toMatchObject({ operation: "sandbox.exec", resource: { nativeId: "box-1" } });
});

it("fails before exec when an adapter has not opted in to abort", async () => {
  const calls: string[][] = [];
  const adapter = docker({
    checkAvailable: async () => true,
    runner: async (args) => {
      calls.push(args);
      return args[0] === "create" ? { ...ok, stdout: "box-1\n" } : ok;
    }
  });
  const capsule = new Capsule({ adapter: { ...adapter, sandbox: { create: adapter.sandbox!.create } } });
  const box = await capsule.sandbox.create({});
  try {
    await expect(box.exec({ command: ["true"], signal: new AbortController().signal })).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    expect(calls.map(([subcommand]) => subcommand)).toEqual(["create", "start"]);
    await expect(box.exec({ command: ["true"] })).resolves.toMatchObject({ exitCode: 0 });
  } finally {
    await box.destroy();
  }
});
