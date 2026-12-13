import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export interface DaytonaWorkerRecord {
  id: string;
  name: string;
  state: string;
  labels: Record<string, string>;
}

/** One fixed provider account. Mutations must not transparently retry. */
export interface DaytonaWorkerClient {
  create(spec: { name: string; target: string; snapshot: string; labels: Record<string, string> }): Promise<DaytonaWorkerRecord>;
  /** Return all matches across pages. */
  list(labels: Record<string, string>): Promise<DaytonaWorkerRecord[]>;
  /** Only the sandbox resource endpoint's 404 maps to null. Propagate all other errors. */
  get(id: string): Promise<DaytonaWorkerRecord | null>;
  delete(id: string): Promise<void>;
}

export interface DaytonaWorkerRequest {
  lease: string;
  target: string;
  snapshot: string;
  requestedAtMs: number;
  ttlMs: number;
}

export type DaytonaWorkerObservation = { id: string; status: "present"; state: string } | { id: string; status: "absent" };

export interface DaytonaWorkerPoolOptions {
  owner: string;
  statePath: string;
  client: DaytonaWorkerClient;
  now?: () => number;
}

type Claim = { config: string; nonce: string; id: string | null; draining: number };
type Action = "ensure" | "observe" | "release";

/** Keep the state file across restarts. TTL limits admission. The actuator must drain on expiry. */
export function daytonaWorkerPool({ owner, statePath, client, now = Date.now }: DaytonaWorkerPoolOptions) {
  if (!owner.trim() || !statePath.trim() || statePath === ":memory:" || statePath.startsWith("file:")) {
    throw new Error("Daytona requires an owner and a durable state path.");
  }
  const path = resolve(statePath);
  let db: DatabaseSync | undefined;
  let closed = false;

  async function open() {
    const { DatabaseSync } = await import("node:sqlite");
    if (closed) throw new Error("Daytona worker pool is closed.");
    if (!db) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const connection = new DatabaseSync(path);
      try {
        connection.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
          CREATE TABLE IF NOT EXISTS capsule_daytona_worker_v1 (
            key TEXT PRIMARY KEY, config TEXT NOT NULL, nonce TEXT NOT NULL,
            id TEXT UNIQUE, draining INTEGER NOT NULL DEFAULT 0
          ) STRICT`);
        db = connection;
      } catch (error) {
        connection.close();
        throw error;
      }
    }
    return db;
  }

  async function locate(request: DaytonaWorkerRequest, action: Action) {
    const { lease, target, snapshot, requestedAtMs, ttlMs } = request;
    const expiresAtMs = requestedAtMs + ttlMs;
    if (
      ![lease, target, snapshot].every((s) => s.trim()) ||
      !Number.isSafeInteger(requestedAtMs) ||
      requestedAtMs < 0 ||
      !Number.isSafeInteger(ttlMs) ||
      ttlMs <= 0 ||
      !Number.isSafeInteger(expiresAtMs)
    ) {
      throw new Error("Invalid Daytona worker request.");
    }
    const key = createHash("sha256").update(lease).digest("hex");
    const name = "capsule-worker-" + key.slice(0, 40);
    const config = JSON.stringify([owner, target, snapshot, requestedAtMs, ttlMs]);
    const store = await open();
    const claim = () => {
      const row = store.prepare("SELECT * FROM capsule_daytona_worker_v1 WHERE key=?").get(key) as unknown as Claim | undefined;
      if (!row || row.config !== config) throw new Error("No matching Daytona lease for this owner and request.");
      if (action === "ensure" && row.draining) throw new Error("Daytona lease is draining.");
      return row;
    };
    const checkTime = () => {
      const time = now();
      if (!Number.isSafeInteger(time) || time < requestedAtMs || time >= expiresAtMs) throw new Error("Daytona lease outside its time window.");
    };

    // The winning insert is the only create permit. A crash at this boundary
    // can leave an unresolved lease. An empty list never authorizes a retry.
    if (action === "ensure") checkTime();
    const send =
      action === "ensure" &&
      store.prepare("INSERT INTO capsule_daytona_worker_v1 (key, config, nonce) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING").run(key, config, randomUUID())
        .changes === 1;
    const current = claim();
    const drain = () => {
      store.prepare("UPDATE capsule_daytona_worker_v1 SET draining=1 WHERE key=? AND nonce=?").run(key, current.nonce);
    };
    if (action === "release") drain();
    const labels = { "fabric.lease": key, "capsule.worker-lease": current.nonce };
    const verify = (record: DaytonaWorkerRecord, expectedId?: string) => {
      if (
        !record?.id?.trim() ||
        (expectedId !== undefined && record.id !== expectedId) ||
        record.name !== name ||
        !record.state?.trim() ||
        !Object.entries(labels).every(([k, v]) => record.labels?.[k] === v)
      ) {
        throw new Error("Daytona worker ownership or identity mismatch.");
      }
      return record;
    };

    let id = current.id;
    if (id === null) {
      let created: DaytonaWorkerRecord | undefined;
      if (send) {
        checkTime();
        try {
          created = await client.create({ name, target, snapshot, labels: { ...labels } });
        } catch {
          // A response may be lost after allocation. Only read to reconcile.
        }
      }
      if (!created) {
        const matches = await client.list({ ...labels });
        if (matches.length !== 1) throw new Error("Daytona allocation unresolved. Expected exactly one matching sandbox.");
        created = matches[0];
      }
      id = verify(created).id;
      if (
        store.prepare("UPDATE capsule_daytona_worker_v1 SET id=? WHERE key=? AND nonce=? AND (id IS NULL OR id=?)").run(id, key, current.nonce, id).changes !==
        1
      )
        throw new Error("Daytona sandbox identity changed.");
    }

    const read = async () => {
      const result = await client.get(id);
      const verified = result === null ? null : verify(result, id);
      // A later stale "started" response must not reopen an absent lease.
      if (!verified || verified.state === "destroyed") drain();
      return verified;
    };
    const worker = await read();
    if (action === "ensure") {
      claim();
      checkTime();
      if (worker?.state !== "started") throw new Error("Daytona worker is not running.");
    }
    return { id, worker, read };
  }

  function observation(id: string, record: DaytonaWorkerRecord | null): DaytonaWorkerObservation {
    if (record === null || record.state === "destroyed") return { id, status: "absent" };
    return { id, status: "present", state: record.state };
  }

  return {
    async ensure(request: DaytonaWorkerRequest): Promise<DaytonaWorkerRecord> {
      const { worker } = await locate(request, "ensure");
      if (!worker) throw new Error("Daytona worker is absent.");
      return worker;
    },
    async observe(request: DaytonaWorkerRequest): Promise<DaytonaWorkerObservation> {
      const { id, worker } = await locate(request, "observe");
      return observation(id, worker);
    },
    async release(request: DaytonaWorkerRequest): Promise<DaytonaWorkerObservation> {
      const { id, worker, read } = await locate(request, "release");
      if (observation(id, worker).status === "absent") return { id, status: "absent" };
      try {
        await client.delete(id);
      } catch {
        // A failed or successful DELETE never proves absence. Recheck by ID.
      }
      return observation(id, await read());
    },
    close() {
      closed = true;
      db?.close();
      db = undefined;
    }
  };
}
