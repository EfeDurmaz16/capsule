import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Capsule, sandboxIntentOwner, type CapsuleOptions, type CreateSandboxSpec, type SandboxDestroyOptions } from "@capsule-sdk/core";
import { docker, type DockerAdapterOptions } from "./docker-adapter.js";
import { runDocker } from "./docker-cli.js";

export interface DockerWorkerRequest {
  sandbox: CreateSandboxSpec & { name: string; image: string; idempotencyKey: string };
  requestedAtMs: number;
  ttlMs: number;
}

export function dockerWorkerKey(engineId: string, job: string | undefined, key: string) {
  if (!key.trim()) throw new Error("Worker requires a stable create key.");
  return JSON.stringify(["capsule.docker.worker.v1", engineId, job ?? null, key]);
}

/** Keep the request in the pool controller's durable queue. Retry with its original timestamp and key. */
export function dockerWorkerPool(
  options: Omit<CapsuleOptions, "adapter" | "sandboxStatePath"> & { sandboxStatePath: string; engineId: string },
  host: DockerAdapterOptions = {}
) {
  if (!options.sandboxStatePath?.trim() || options.sandboxStatePath === ":memory:" || options.sandboxStatePath.startsWith("file:"))
    throw new Error("Worker provisioning requires a durable sandbox state path.");
  const capsule = new Capsule({ ...options, adapter: docker(host) });
  const runner = host.runner ?? runDocker;

  const workerKey = (key: string) => dockerWorkerKey(options.engineId, options.owner?.job, key);
  const assertEngine = async () => {
    const info = await runner(["info", "--format", "{{.ID}}"], { timeoutMs: 5_000 });
    if (!options.engineId || info.exitCode !== 0 || info.stdout.trim() !== options.engineId) throw new Error("Worker Docker Engine changed.");
  };

  // Record expiry before any provider call. Drain intent and observation commits
  // are serialized so a late create response cannot admit a draining worker.
  const lease = async (key: string, mode: "provision" | "drain", expiresAtMs?: number, id?: string) => {
    const { DatabaseSync } = await import("node:sqlite");
    mkdirSync(dirname(options.sandboxStatePath), { recursive: true });
    const db = new DatabaseSync(options.sandboxStatePath);
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
      db.exec("CREATE TABLE IF NOT EXISTS capsule_worker_lease_v1 (key TEXT PRIMARY KEY, expiry INTEGER NOT NULL, draining INTEGER NOT NULL, id TEXT)");
      if (mode === "provision") {
        db.prepare("INSERT INTO capsule_worker_lease_v1 VALUES(?, ?, 0, NULL) ON CONFLICT(key) DO NOTHING").run(key, expiresAtMs!);
      }
      const row = db.prepare("SELECT expiry, draining, id FROM capsule_worker_lease_v1 WHERE key=?").get(key);
      if (!row) throw new Error("No durable worker ownership claim.");
      if (expiresAtMs !== undefined && row.expiry !== expiresAtMs) throw new Error("Worker request expiry changed.");
      if (mode === "provision" && (row.draining || Number(row.expiry) <= Date.now())) throw new Error("Worker is draining or expired.");
      if (id && row.id && row.id !== id) throw new Error("Owned worker identity changed.");
      if (mode === "drain") db.prepare("UPDATE capsule_worker_lease_v1 SET draining=1 WHERE key=?").run(key);
      if (id && !row.id) db.prepare("UPDATE capsule_worker_lease_v1 SET id=? WHERE key=?").run(id, key);
      db.exec("COMMIT");
      return id ?? row.id;
    } finally {
      db.close();
    }
  };

  const expiry = ({ requestedAtMs, ttlMs }: DockerWorkerRequest) => {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 86_400_000) throw new Error("Worker TTL must be between 1 ms and 24 hours.");
    if (!Number.isSafeInteger(requestedAtMs) || requestedAtMs > Date.now()) throw new Error("Invalid worker request time.");
    return requestedAtMs + ttlMs;
  };

  const worker = {
    async provision(request: DockerWorkerRequest) {
      const { sandbox } = request;
      const expiresAtMs = expiry(request);
      const spec = {
        ...sandbox,
        idempotencyKey: workerKey(sandbox.idempotencyKey),
        labels: { ...sandbox.labels, capsule_worker_expires_ms: String(expiresAtMs) }
      };
      if (Date.now() >= expiresAtMs) throw new Error("Worker request has expired.");
      await assertEngine();
      await lease(spec.idempotencyKey, "provision", expiresAtMs);
      const box = await capsule.sandbox.create(spec);
      await assertEngine();
      await lease(spec.idempotencyKey, "provision", expiresAtMs, box.handle.id);
      return { status: "observed" as const, id: box.handle.id, expiresAtMs };
    },
    /** Retry after expiry, drain, or a lost create response using the original create key. */
    async release(createKey: string, destroyOptions?: SandboxDestroyOptions) {
      const key = workerKey(createKey);
      await lease(key, "drain");
      const owner = await sandboxIntentOwner(options.sandboxStatePath, key);
      if (!owner) throw new Error("No durable worker ownership claim.");
      const list = async () => {
        await assertEngine();
        const result = await runner(["ps", "-a", "--no-trunc", "--filter", `label=capsule_sandbox_owner=${owner}`, "--format", "{{.ID}}"], {
          timeoutMs: 20_000
        });
        if (result.exitCode !== 0 || result.timedOut) throw new Error("Unable to verify worker presence.");
        const id = result.stdout.trim();
        if (id && !/^[a-f0-9]{64}$/.test(id)) throw new Error("Ambiguous Docker worker identity.");
        return id;
      };
      const id = await list();
      const recorded = await lease(key, "drain", undefined, id || undefined);
      if (!recorded) throw new Error("Worker creation unresolved. Retry cleanup after provider observation.");
      if (id) {
        const box = await capsule.sandbox.attach({ id });
        await box.destroy(destroyOptions);
        if (await list()) throw new Error("Worker still present after removal.");
      }
      await assertEngine();
      return { status: "absent" as const };
    }
  };
  return {
    ...worker,
    /** Invoke on controller ticks, including immediately after controller restart. */
    async reconcile(request: DockerWorkerRequest, destroyOptions?: SandboxDestroyOptions) {
      const expiresAtMs = expiry(request);
      if (Date.now() < expiresAtMs) return worker.provision(request);
      await lease(workerKey(request.sandbox.idempotencyKey), "drain", expiresAtMs);
      return worker.release(request.sandbox.idempotencyKey, destroyOptions);
    }
  };
}
