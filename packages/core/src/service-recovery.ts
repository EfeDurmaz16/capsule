import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AdapterContext, ServiceAdapter } from "./adapters.js";
import { sha256 } from "./artifacts.js";
import { canonicalJson } from "./canonical.js";
import { UnsupportedCapabilityError } from "./errors.js";
import type { DeployServiceSpec, ServiceDeployment, ServicePromotionGrant } from "./types.js";

async function claimIntent(path: string, key: string, fingerprint: string) {
  const { DatabaseSync } = await import("node:sqlite");
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL");
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='intent'").get()) {
      throw new Error("This state belongs to the earlier deployment example. Resume it with the original example and state.");
    }
    db.exec("CREATE TABLE IF NOT EXISTS capsule_deploy_intents_v1 (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, owner TEXT NOT NULL)");
    const inserted = db.prepare("INSERT INTO capsule_deploy_intents_v1 VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING").run(key, fingerprint, randomUUID());
    const row = db.prepare("SELECT owner, fingerprint FROM capsule_deploy_intents_v1 WHERE key=?").get(key);
    if (!row || row.fingerprint !== fingerprint || typeof row.owner !== "string") {
      throw new Error("Deployment key is already bound to another specification or provider target.");
    }
    return { create: inserted.changes === 1, owner: row.owner };
  } finally {
    db.close();
  }
}

export async function recoverableDeploy(
  path: string,
  provider: string,
  service: ServiceAdapter,
  spec: DeployServiceSpec,
  job: string | undefined,
  ownedSpec: () => DeployServiceSpec,
  context: AdapterContext,
  resolvePromotion?: (key: string) => Promise<ServicePromotionGrant | null>
): Promise<ServiceDeployment> {
  const recovery = service.recovery;
  if (!recovery) throw new UnsupportedCapabilityError("service.deploy", "This adapter does not support durable deployment recovery.");
  if (!path.trim() || path === ":memory:" || path.startsWith("file:")) throw new Error("Deployment state requires a durable filesystem path.");
  if (!spec.idempotencyKey?.trim()) throw new Error("Durable service.deploy requires an idempotencyKey.");
  if (!spec.image || !/^.+@sha256:[0-9a-f]{64}$/.test(spec.image)) throw new Error("Durable service.deploy requires an immutable image digest.");
  if (Object.hasOwn(spec.labels ?? {}, recovery.ownerLabel)) throw new Error("The deployment owner label is reserved for Capsule.");

  const { approval: _approval, ...desired } = spec;
  const scope = recovery.scope;
  let promotion: string | undefined;
  if (resolvePromotion) {
    const grant = await resolvePromotion(spec.idempotencyKey);
    if (
      !grant?.id?.trim() ||
      grant.image !== spec.image ||
      grant.provider !== provider ||
      grant.scope !== scope ||
      grant.serviceName !== spec.name ||
      spec.source !== undefined
    ) {
      throw new Error("No matching service promotion approval for this image and target.");
    }
    promotion = grant.id;
  }
  const fingerprint = sha256(canonicalJson({ provider, scope, job, desired, ...(promotion && { promotion }) }));
  await recovery.validate?.(spec, context);
  const intent = await claimIntent(path, sha256(spec.idempotencyKey), fingerprint);
  let created: ServiceDeployment | undefined;
  const startedAt = new Date();
  if (intent.create) {
    const deployment = ownedSpec();
    created = await service.deploy(
      { ...deployment, labels: { ...deployment.labels, [recovery.ownerLabel]: intent.owner } },
      { ...context, deploymentOwner: intent.owner }
    );
  }
  // An accepted create may not yet be visible. Probe briefly, then let the caller retry later.
  for (const waitMs of [0, 100, 300]) {
    if (waitMs) await delay(waitMs);
    const result = await recovery.observe(spec, intent.owner, context);
    if (!result) continue;
    if (result.status === "failed" || result.status === "deleted") throw new Error(`Deployment is ${result.status}.`);

    const receipt =
      created?.receipt ??
      (context.receipts
        ? context.createReceipt({
            type: "service.deploy",
            capabilityPath: "service.deploy",
            startedAt,
            image: spec.image,
            policy: context.evaluatePolicy({ env: spec.env }),
            resource: { id: result.id, name: result.name, status: result.status },
            metadata: { recovered: !intent.create }
          })
        : undefined);
    return receipt ? { ...result, receipt } : result;
  }
  throw new Error("Deployment is unresolved. Preserve the state and retry the same command to observe again.");
}
