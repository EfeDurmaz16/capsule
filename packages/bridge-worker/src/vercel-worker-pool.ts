import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Sandbox } from "@vercel/sandbox";
import { getVercelSandbox, isVercelSandboxMissing, vercelConnector, type VercelAuth, type VercelConnection } from "./vercel.js";
import { createDeadlineMs, deferCreates, finishCreate, reserveCreate } from "./vercel-create-gate.js";

const leaseTag = "capsule.worker-lease";
const maxTtlMs = 45 * 60_000;

export type VercelWorkerPoolOptions = VercelAuth & {
  binding: { account: string; project: string };
  owner: string;
  statePath: string;
  /** Override transport for a compatible test endpoint. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
};

export interface VercelWorkerRequest {
  sandbox: { idempotencyKey: string; image?: string };
  requestedAtMs: number;
  ttlMs: number;
}

export type VercelWorkerObservation =
  | { status: "observed"; id: string; expiresAtMs: number }
  | { status: "pending"; id: string; expiresAtMs: number }
  | { status: "absent"; reason?: "never_started" };

/** No prior claim for this key and the request was refused before admission. */
export class VercelWorkerPreflightRefused extends DOMException {}

type SweepEntry = {
  id: string;
  expiresAtMs: number;
  reason: "draining" | "expired";
  status: "candidate" | "absent" | "pending" | "failed";
};

interface Lease {
  name: string;
  claim: string;
  config: string;
  expiresAtMs: number;
  sent: number;
  session: string | null;
  draining: number;
}

// A terminal, unsubmitted claim or a definitive denial of the sole create.
// Missing rows, missing provider resources and failed reads cannot prove this.
function neverStarted(lease: Lease) {
  return lease.draining === 1 && lease.sent === 0 && lease.session === null;
}

const neverStartedObservation = Object.freeze({ status: "absent", reason: "never_started" } as const);

/** Control one project-scoped pool of expendable named sandboxes. Retain the state file across restarts. */
export function vercelWorkerPool(options: VercelWorkerPoolOptions) {
  const { account, project } = options.binding;
  const { owner, statePath } = options;
  const connect = vercelConnector(options);
  if (![owner, statePath].every((value) => value.trim()) || statePath === ":memory:" || statePath.startsWith("file:")) {
    throw new Error("Vercel worker provisioning requires explicit credentials, an owner and a durable state path.");
  }

  const path = resolve(statePath);
  const scope = createHash("sha256")
    .update(JSON.stringify([account, project, owner]))
    .digest("hex");
  const now = options.now ?? Date.now;

  function mutation(connection: VercelConnection, creating?: Lease) {
    const scopedFetch = connection.fetch;
    const controller = new AbortController();
    const once: typeof globalThis.fetch = async (input, init) => {
      if (init?.method !== "POST" && init?.method !== "DELETE") return scopedFetch(input, init);
      // The provider SDK retries network errors and 429/5xx. A create replay could
      // arrive after a concurrent drain removed the first sandbox. Observe instead.
      try {
        const response = await scopedFetch(input, init);
        // Only the sole create's own authorization refusal proves non-creation.
        // A later read or delete denial says nothing about an earlier submission.
        if (
          creating &&
          init.method === "POST" &&
          (response.status === 401 || response.status === 403) &&
          new URL(input instanceof Request ? input.url : input).pathname === "/v3/sandboxes"
        ) {
          await transaction((db) => {
            // Retire the key permanently, using the same state as a drained unsent lease.
            const retired = db
              .prepare("UPDATE capsule_vercel_worker_v1 SET draining=1, sent=0 WHERE name=? AND claim=? AND sent=1 AND session IS NULL")
              .run(creating.name, creating.claim);
            if (retired.changes) db.prepare("DELETE FROM capsule_vercel_sweep_v1 WHERE scope=? AND name=?").run(scope, creating.name);
          });
        }
        if (init.method === "POST" && (response.status === 429 || response.status === 503)) {
          const retryAfter = response.headers.get("retry-after");
          await transaction((db) => deferCreates(db, account, retryAfter, now()));
        }
        if (response.status === 429 || response.status >= 500) {
          controller.abort(new Error(`Vercel worker mutation returned HTTP ${response.status}; verify by observation.`));
        }
        return response;
      } catch (error) {
        controller.abort(error);
        throw error;
      }
    };
    return { credentials: { ...connection, fetch: once }, signal: controller.signal };
  }
  const nameFor = (key: string) => {
    if (!key.trim()) throw new Error("Worker requires a stable create key.");
    const identity = JSON.stringify([account, project, owner, key]);
    return "capsule-worker-" + createHash("sha256").update(identity).digest("hex").slice(0, 40);
  };

  async function transaction<T>(action: (db: import("node:sqlite").DatabaseSync) => T): Promise<T> {
    const { DatabaseSync } = await import("node:sqlite");
    mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
      db.exec(`CREATE TABLE IF NOT EXISTS capsule_vercel_worker_v1 (
        name TEXT PRIMARY KEY, claim TEXT NOT NULL, config TEXT NOT NULL,
        expiresAtMs INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0, session TEXT,
        draining INTEGER NOT NULL DEFAULT 0
      )`);
      // A sandbox name hashes the key with its scope. Old names alone cannot prove membership.
      db.exec(`CREATE TABLE IF NOT EXISTS capsule_vercel_sweep_v1 (
        scope TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(scope, name)
      )`);
      const result = action(db);
      db.exec("COMMIT");
      return result;
    } finally {
      db.close();
    }
  }

  function findLease(db: import("node:sqlite").DatabaseSync, name: string): Lease | undefined {
    return db.prepare("SELECT * FROM capsule_vercel_worker_v1 WHERE name=?").get(name) as unknown as Lease | undefined;
  }

  function row(db: import("node:sqlite").DatabaseSync, name: string): Lease {
    const lease = findLease(db, name);
    if (!lease) throw new Error("No durable Vercel worker ownership claim.");
    return lease;
  }

  function fixedRequest(request: VercelWorkerRequest) {
    const { ttlMs, requestedAtMs, sandbox } = request;
    const expiresAtMs = requestedAtMs + ttlMs;
    if (
      !Number.isSafeInteger(ttlMs) ||
      ttlMs <= 0 ||
      ttlMs > maxTtlMs ||
      !Number.isSafeInteger(requestedAtMs) ||
      requestedAtMs < 0 ||
      requestedAtMs > now() ||
      !Number.isSafeInteger(expiresAtMs)
    ) {
      throw new Error("Vercel worker requires a valid request time and TTL up to 45 minutes.");
    }
    return {
      name: nameFor(sandbox.idempotencyKey),
      config: JSON.stringify([requestedAtMs, ttlMs, sandbox.image ?? null]),
      expiresAtMs
    };
  }

  async function lookup(lease: Lease, credentials?: VercelConnection) {
    const sandbox = await getVercelSandbox(Sandbox, credentials ?? (await connect()), lease.name);
    if (sandbox && (sandbox.name !== lease.name || sandbox.persistent || sandbox.tags?.[leaseTag] !== lease.claim)) {
      throw new Error("Vercel worker ownership does not match the recorded lease.");
    }
    return sandbox;
  }

  async function noteObservation(lease: Lease, sandbox: Sandbox | undefined): Promise<VercelWorkerObservation> {
    return transaction((db) => {
      const current = row(db, lease.name);
      const session = sandbox?.currentSession().sessionId;
      if (sandbox && !session) throw new Error("Vercel worker has no verifiable session.");
      if (session && current.session && current.session !== session) {
        throw new Error("Vercel worker session changed under the recorded lease.");
      }
      if (session && !current.session) {
        db.prepare("UPDATE capsule_vercel_worker_v1 SET session=? WHERE name=?").run(session, lease.name);
      }
      if (sandbox?.status === "running" && !current.draining && now() < current.expiresAtMs) {
        return { status: "observed", id: current.name, expiresAtMs: current.expiresAtMs };
      }
      if (!sandbox && (current.session || neverStarted(current))) {
        if (current.draining) db.prepare("DELETE FROM capsule_vercel_sweep_v1 WHERE scope=? AND name=?").run(scope, lease.name);
        return neverStarted(current) ? neverStartedObservation : { status: "absent" };
      }
      return { status: "pending", id: current.name, expiresAtMs: current.expiresAtMs };
    });
  }

  async function observe(key: string): Promise<VercelWorkerObservation> {
    const lease = await transaction((db) => row(db, nameFor(key)));
    if (neverStarted(lease)) return neverStartedObservation;
    return noteObservation(lease, await lookup(lease));
  }

  async function provision(request: VercelWorkerRequest): Promise<VercelWorkerObservation> {
    const { name, config, expiresAtMs } = fixedRequest(request);
    // A failed exchange must not consume this key's only permitted create.
    const connection = await connect().catch(async (error: unknown) => {
      // A renewal failure on a retry does not disprove a previous submission.
      // Check the durable claim, never infer absence from the credential error itself.
      if (!(error instanceof DOMException) || (await transaction((db) => !!findLease(db, name)))) throw error;
      throw new VercelWorkerPreflightRefused(error.message, error.name);
    });
    const { lease, send, deferred, admittedAt } = await transaction((db) => {
      if (now() >= expiresAtMs) {
        const message = "Vercel worker request has expired.";
        if (!findLease(db, name)) throw new VercelWorkerPreflightRefused(message, "AbortError");
        throw new Error(message);
      }
      db.prepare("INSERT INTO capsule_vercel_worker_v1 (name, claim, config, expiresAtMs) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO NOTHING").run(
        name,
        randomUUID(),
        config,
        expiresAtMs
      );
      const current = row(db, name);
      if (current.config !== config) throw new Error("Vercel worker request changed under the same key.");
      if (current.draining) throw new Error("Vercel worker is draining.");
      db.prepare("INSERT OR IGNORE INTO capsule_vercel_sweep_v1 (scope, name) VALUES (?, ?)").run(scope, name);
      const admittedAt = now();
      if (!current.sent && !reserveCreate(db, account, current.claim, admittedAt)) {
        return { lease: current, send: false, deferred: true, admittedAt };
      }
      // Claim the sole create before calling the provider. After an ambiguous reply or process crash,
      // retries only observe this name; an initial 404 cannot prove the original request will not land.
      if (!current.sent) db.prepare("UPDATE capsule_vercel_worker_v1 SET sent=1 WHERE name=?").run(name);
      return { lease: current, send: !current.sent, deferred: false, admittedAt };
    });
    if (deferred) return { status: "pending", id: name, expiresAtMs };
    if (send) {
      try {
        const dispatchAt = now();
        const timeout = expiresAtMs - dispatchAt;
        const remaining = Math.min(timeout, admittedAt + createDeadlineMs - dispatchAt);
        if (remaining <= 0) throw new Error("Vercel worker request expired before dispatch.");
        const { credentials, signal } = mutation(connection, lease);
        await Sandbox.create({
          ...credentials,
          signal: AbortSignal.any([signal, AbortSignal.timeout(remaining)]),
          name,
          persistent: false,
          timeout,
          resources: { vcpus: 1 },
          tags: { [leaseTag]: lease.claim },
          ...(request.sandbox.image === undefined ? {} : { image: request.sandbox.image })
        });
      } finally {
        await transaction((db) => finishCreate(db, account, lease.claim));
      }
    }
    return noteObservation(lease, await lookup(lease, connection));
  }

  async function release(key: string): Promise<VercelWorkerObservation> {
    return drain(nameFor(key), false);
  }

  async function drain(name: string, fromSweep: boolean): Promise<VercelWorkerObservation> {
    const lease = await transaction((db) => {
      const current = row(db, name);
      if (fromSweep) {
        if (!db.prepare("SELECT 1 FROM capsule_vercel_sweep_v1 WHERE scope=? AND name=?").get(scope, name)) return;
        if (!current.draining && !(current.expiresAtMs <= now())) throw new Error("Vercel worker is still active.");
      }
      db.prepare("UPDATE capsule_vercel_worker_v1 SET draining=1 WHERE name=?").run(current.name);
      return current;
    });
    if (!lease) return { status: "absent" };
    if (!lease.sent) return noteObservation(lease, undefined);
    const { credentials, signal } = mutation(await connect());
    const sandbox = await lookup(lease, credentials);
    if (!sandbox) return noteObservation(lease, sandbox);
    await noteObservation(lease, sandbox);
    try {
      await sandbox.delete({ deleteOrphanSnapshots: true, signal });
    } catch (error) {
      if (!isVercelSandboxMissing(error)) throw error;
    }
    return noteObservation(lease, await lookup(lease));
  }

  /** Scan one page of this owner's expired or draining leases. Only apply:true contacts Vercel. */
  async function sweep({ apply = false, after = "", limit = 50 }: { apply?: boolean; after?: string; limit?: number } = {}) {
    if (typeof apply !== "boolean" || typeof after !== "string" || !Number.isSafeInteger(limit) || limit < 1 || limit > 250) {
      throw new Error("Use a boolean apply flag, a string cursor and a sweep limit from 1 to 250.");
    }
    const page: { entries: SweepEntry[]; next?: string } = { entries: [] };
    if (!existsSync(path)) return page;
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='capsule_vercel_sweep_v1'").get()) return page;
      const rows = db
        .prepare(
          `SELECT s.name, l.expiresAtMs, l.draining
        FROM capsule_vercel_sweep_v1 s JOIN capsule_vercel_worker_v1 l ON l.name=s.name
        WHERE s.scope=? AND s.name>? AND (l.draining=1 OR l.expiresAtMs<=?)
        ORDER BY s.name LIMIT ?`
        )
        .all(scope, after, now(), limit + 1);
      for (const item of rows.slice(0, limit)) {
        page.entries.push({
          id: String(item.name),
          expiresAtMs: Number(item.expiresAtMs),
          reason: item.draining ? "draining" : "expired",
          status: "candidate"
        });
      }
      if (rows.length > limit) page.next = page.entries[limit - 1].id;
    } finally {
      db.close();
    }
    if (apply) {
      for (const entry of page.entries) {
        try {
          const result = await drain(entry.id, true);
          entry.status = result.status === "absent" ? "absent" : "pending";
        } catch {
          // Keep failures discoverable and do not expose raw provider errors or credentials.
          entry.status = "failed";
        }
      }
    }
    return page;
  }

  return {
    provision,
    observe,
    release,
    sweep,
    async reconcile(request: VercelWorkerRequest): Promise<VercelWorkerObservation> {
      const fixed = fixedRequest(request);
      const current = await transaction((db) => findLease(db, fixed.name));
      if (current && current.config !== fixed.config) throw new Error("Vercel worker request changed under the same key.");
      if (current?.draining || now() >= fixed.expiresAtMs) {
        if (!current) throw new VercelWorkerPreflightRefused("Vercel worker request has expired.", "AbortError");
        return release(request.sandbox.idempotencyKey);
      }
      try {
        return await provision(request);
      } catch (error) {
        const lease = await transaction((db) => findLease(db, fixed.name));
        if (lease?.config === fixed.config && neverStarted(lease)) return neverStartedObservation;
        throw error;
      }
    }
  };
}
