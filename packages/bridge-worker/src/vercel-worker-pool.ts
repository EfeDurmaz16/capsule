import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Sandbox } from "@vercel/sandbox";
import { getVercelSandbox, isVercelSandboxMissing, type VercelConnection } from "./vercel.js";
import { createDeadlineMs, deferCreates, finishCreate, reserveCreate } from "./vercel-create-gate.js";

const leaseTag = "capsule.worker-lease";
const maxTtlMs = 45 * 60_000;

export interface VercelWorkerPoolOptions {
  binding: { account: string; project: string };
  token: string;
  owner: string;
  statePath: string;
  /** Override transport for a compatible test endpoint. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

export interface VercelWorkerRequest {
  sandbox: { idempotencyKey: string; image?: string };
  requestedAtMs: number;
  ttlMs: number;
}

export type VercelWorkerObservation =
  { status: "observed"; id: string; expiresAtMs: number } | { status: "pending"; id: string; expiresAtMs: number } | { status: "absent" };

interface Lease {
  name: string;
  claim: string;
  config: string;
  expiresAtMs: number;
  sent: number;
  session: string | null;
  draining: number;
}

/** Control one project-scoped pool of expendable named sandboxes. Retain the state file across restarts. */
export function vercelWorkerPool(options: VercelWorkerPoolOptions) {
  const { account, project } = options.binding;
  const { token, owner, statePath, fetch } = options;
  if (![account, project, token, owner, statePath].every((value) => value.trim()) || statePath === ":memory:" || statePath.startsWith("file:")) {
    throw new Error("Vercel worker provisioning requires explicit credentials, an owner and a durable state path.");
  }

  const path = resolve(statePath);
  const now = options.now ?? Date.now;
  const transport = fetch ?? globalThis.fetch;
  const scopedFetch: typeof globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    // The SDK can derive the team from a JWT. Check the actual transport scope.
    const requestProject =
      init?.method === "POST" && typeof init.body === "string"
        ? (JSON.parse(init.body) as { projectId?: unknown }).projectId
        : url.searchParams.get("projectId");
    if (url.origin !== "https://api.vercel.com" || url.searchParams.get("teamId") !== account || requestProject !== project) {
      throw new DOMException("Vercel worker transport scope changed.", "AbortError");
    }
    return transport(input, { ...init, redirect: "error" });
  };
  const connection: VercelConnection = { teamId: account, projectId: project, token, fetch: scopedFetch };

  function mutation() {
    const controller = new AbortController();
    const once: typeof globalThis.fetch = async (input, init) => {
      if (init?.method !== "POST" && init?.method !== "DELETE") return scopedFetch(input, init);
      // The provider SDK retries network errors and 429/5xx. A create replay could
      // arrive after a concurrent drain removed the first sandbox. Observe instead.
      try {
        const response = await scopedFetch(input, init);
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

  async function lookup(lease: Lease, credentials = connection) {
    const sandbox = await getVercelSandbox(Sandbox, credentials, lease.name);
    if (sandbox && (sandbox.name !== lease.name || sandbox.persistent || sandbox.tags?.[leaseTag] !== lease.claim)) {
      throw new Error("Vercel worker ownership does not match the recorded lease.");
    }
    return sandbox;
  }

  async function noteObservation(lease: Lease, sandbox: Sandbox | undefined): Promise<VercelWorkerObservation> {
    return transaction((db) => {
      const current = row(db, lease.name);
      const session = sandbox?.currentSession().sessionId;
      if (session && current.session && current.session !== session) {
        throw new Error("Vercel worker session changed under the recorded lease.");
      }
      if (session && !current.session) {
        db.prepare("UPDATE capsule_vercel_worker_v1 SET session=? WHERE name=?").run(session, lease.name);
      }
      if (sandbox?.status === "running" && !current.draining && now() < current.expiresAtMs) {
        return { status: "observed", id: current.name, expiresAtMs: current.expiresAtMs };
      }
      if (!sandbox && (current.session || (current.draining && !current.sent))) return { status: "absent" };
      return { status: "pending", id: current.name, expiresAtMs: current.expiresAtMs };
    });
  }

  async function observe(key: string): Promise<VercelWorkerObservation> {
    const lease = await transaction((db) => row(db, nameFor(key)));
    return noteObservation(lease, await lookup(lease));
  }

  async function provision(request: VercelWorkerRequest): Promise<VercelWorkerObservation> {
    const { name, config, expiresAtMs } = fixedRequest(request);
    const { lease, send, deferred, admittedAt } = await transaction((db) => {
      if (now() >= expiresAtMs) throw new Error("Vercel worker request has expired.");
      db.prepare("INSERT INTO capsule_vercel_worker_v1 (name, claim, config, expiresAtMs) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO NOTHING").run(
        name,
        randomUUID(),
        config,
        expiresAtMs
      );
      const current = row(db, name);
      if (current.config !== config) throw new Error("Vercel worker request changed under the same key.");
      if (current.draining) throw new Error("Vercel worker is draining.");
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
        const { credentials, signal } = mutation();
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
    return noteObservation(lease, await lookup(lease));
  }

  async function release(key: string): Promise<VercelWorkerObservation> {
    const lease = await transaction((db) => {
      const current = row(db, nameFor(key));
      db.prepare("UPDATE capsule_vercel_worker_v1 SET draining=1 WHERE name=?").run(current.name);
      return current;
    });
    if (!lease.sent) return { status: "absent" };
    const { credentials, signal } = mutation();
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

  return {
    provision,
    observe,
    release,
    async reconcile(request: VercelWorkerRequest): Promise<VercelWorkerObservation> {
      const fixed = fixedRequest(request);
      const current = await transaction((db) => findLease(db, fixed.name));
      if (current && current.config !== fixed.config) throw new Error("Vercel worker request changed under the same key.");
      if (current?.draining || now() >= fixed.expiresAtMs) return release(request.sandbox.idempotencyKey);
      return provision(request);
    }
  };
}
