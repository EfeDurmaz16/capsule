import type { AdapterContext, SandboxAdapter } from "./adapters.js";
import { sha256 } from "./artifacts.js";
import { canonicalJson } from "./canonical.js";
import { claimIntent } from "./durable-intent.js";
import { UnknownOutcomeError, UnsupportedCapabilityError } from "./errors.js";
import type { CreateSandboxSpec, Sandbox } from "./types.js";

export async function recoverableSandbox(
  path: string,
  provider: string,
  adapter: SandboxAdapter,
  spec: CreateSandboxSpec,
  job: string | undefined,
  ownedSpec: () => CreateSandboxSpec,
  context: AdapterContext
): Promise<Sandbox> {
  const recovery = adapter.recovery;
  if (!recovery) throw new UnsupportedCapabilityError("sandbox.create", "This adapter does not support durable sandbox recovery.");
  if (!path.trim() || path === ":memory:" || path.startsWith("file:")) throw new Error("Sandbox state requires a durable filesystem path.");
  if (!spec.idempotencyKey?.trim()) throw new Error("Durable sandbox.create requires an idempotencyKey.");
  if (!spec.name?.trim()) throw new Error("Durable sandbox.create requires a sandbox name.");
  if (!spec.image || !/^[^\s-]\S*@sha256:[0-9a-f]{64}$/.test(spec.image)) throw new Error("Durable sandbox.create requires an immutable image digest.");
  if (Object.hasOwn(spec.labels ?? {}, recovery.ownerLabel)) throw new Error("The sandbox recovery owner label is reserved for Capsule.");

  const { approval: _approval, ...desired } = spec;
  const scope = await recovery.scope(spec, context);
  const fingerprint = sha256(canonicalJson({ provider, scope, job, desired }));
  const intent = await claimIntent(
    path,
    `sandbox:${sha256(spec.idempotencyKey)}`,
    fingerprint,
    "Sandbox key is already bound to another specification or provider target."
  );

  const startedAt = new Date();
  let created: Sandbox | undefined;
  if (intent.create) {
    const owned = ownedSpec();
    created = await adapter.create({ ...owned, labels: { ...owned.labels, [recovery.ownerLabel]: intent.owner } }, context);
  }

  const sandbox = await recovery.observe(spec, intent.owner, context);
  if (!sandbox || sandbox.handle.provider !== provider || !sandbox.handle.id || (created && sandbox.handle.id !== created.handle.id)) {
    throw new UnknownOutcomeError("Sandbox creation is unresolved. Preserve the state and call sandbox.create with the same specification to observe again.", {
      operation: "sandbox.create"
    });
  }
  if ((await recovery.scope(spec, context)) !== scope) {
    throw new UnknownOutcomeError("Sandbox provider target changed during recovery. Preserve the state and use the original target.", {
      operation: "sandbox.create"
    });
  }
  if (!intent.create && context.receipts) {
    context.createReceipt({
      type: "sandbox.create",
      capabilityPath: "sandbox.create",
      startedAt,
      image: spec.image,
      policy: context.evaluatePolicy({ env: spec.env, timeoutMs: spec.timeoutMs }),
      resource: { id: sandbox.handle.id, name: spec.name, status: "running" },
      metadata: { recovered: true }
    });
  }
  return sandbox;
}
