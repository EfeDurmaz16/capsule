import { Capsule } from "@capsule-sdk/core";
import { expect, it, vi } from "vitest";
import { e2b } from "./index.js";

it("forwards the exec timeout in milliseconds independently of the sandbox creation timeout", async () => {
  const run = vi.fn(async (_command: string, _options?: { timeoutMs?: number }) => ({
    exitCode: 0,
    stdout: "",
    stderr: ""
  }));
  const create = vi.fn(async () => ({
    sandboxId: "e2b-exec-timeout",
    commands: { run },
    files: {
      write: async () => {},
      read: async () => new Uint8Array(),
      list: async () => []
    },
    kill: async () => {}
  }));
  const capsule = new Capsule({ adapter: e2b({ sandboxClass: { create } }) });
  const sandbox = await capsule.sandbox.create({ image: "base", timeoutMs: 30_000 });

  await sandbox.exec({ command: "true", timeoutMs: 1501 });
  await sandbox.exec({ command: "true" });

  expect(create).toHaveBeenCalledWith("base", expect.objectContaining({ timeoutMs: 30_000 }));
  expect(run.mock.calls.map(([, options]) => options?.timeoutMs)).toStrictEqual([1501, undefined]);
});
