import type { Capsule, CreateSandboxSpec, ExecSpec } from "@capsule-sdk/core";

/** Run one backend request in its own sandbox. Pass the framework's request signal. */
export async function runRequest(capsule: Capsule, sandbox: CreateSandboxSpec, command: ExecSpec["command"], signal: AbortSignal) {
  signal.throwIfAborted();
  const box = await capsule.sandbox.create(sandbox);
  try {
    return await box.exec({ command, signal });
  } finally {
    await box.destroy();
  }
}
