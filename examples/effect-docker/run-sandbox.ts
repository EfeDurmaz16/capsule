import type { Capsule, CreateSandboxSpec, ExecSpec } from "@capsule-sdk/core";
import { Effect } from "effect";

export function runSandbox(capsule: Capsule, spec: CreateSandboxSpec, command: ExecSpec["command"]) {
  return Effect.acquireUseRelease(
    Effect.tryPromise(() => capsule.sandbox.create(spec)),
    (sandbox) => Effect.tryPromise((signal) => sandbox.exec({ command, signal })),
    (sandbox) => Effect.orDie(Effect.tryPromise(() => sandbox.destroy()))
  );
}
