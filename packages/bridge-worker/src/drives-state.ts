import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export interface WorkerDrives<Plan> {
  create(key: string): Promise<string>;
  fork(source: string, key: string): Promise<string>;
  withMount<T>(id: string, run: (plan: Plan) => Promise<T>): Promise<T>;
  withSnapshot<T>(id: string, run: (plan: Plan) => Promise<T>): Promise<T>;
  destroy(id: string): Promise<void>;
}

export interface DriveClaim {
  id: string;
  identity: string;
}

interface Backend<Plan> {
  provision(id: string, source: DriveClaim | undefined, submitted: () => void): Promise<string>;
  mount<T>(claim: DriveClaim, readOnly: boolean, run: (plan: Plan) => Promise<T>): Promise<T>;
  destroy(claim: DriveClaim): Promise<void>;
}

function digest(fields: string[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

// The journal is private to the controller. A key identifies one creation for its
// entire lifetime, including after deletion. Never claim a resource by name alone.
export function driveStore<Plan>(statePath: string, scopeFields: string[], backend: Backend<Plan>): WorkerDrives<Plan> {
  if (!statePath?.trim() || statePath === ":memory:" || statePath.startsWith("file:") || scopeFields.some((v) => !v?.trim())) {
    throw new Error("Drives require an explicit owner, provider scope and durable state path.");
  }
  const path = resolve(statePath);
  const scope = digest(scopeFields);
  async function transaction<T>(fn: (db: DatabaseSync) => T): Promise<T> {
    const { DatabaseSync } = await import("node:sqlite");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path);
    try {
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS capsule_drive_v1(
          id TEXT PRIMARY KEY, scope TEXT NOT NULL, request TEXT NOT NULL, source TEXT,
          identity TEXT, leases INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0,
          UNIQUE(scope, request))`);
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } finally {
      db.close();
    }
  }

  // A negative lease is exclusive. Read-only snapshots can coexist. A controller
  // crash leaves a busy claim for reconciliation instead of guessing the writer stopped.
  function acquire(db: DatabaseSync, id: string, mode: "read" | "write" | "destroy") {
    const delta = mode === "read" ? 1 : -1;
    const row = db.prepare("SELECT * FROM capsule_drive_v1 WHERE scope=? AND id=?").get(scope, id);
    if (!row || typeof row.identity !== "string") throw new Error("No confirmed drive ownership.");
    if (row.deleted) {
      if (mode === "destroy") return;
      throw new Error("Drive already destroyed.");
    }
    if (row.leases !== 0 && (mode !== "read" || Number(row.leases) < 0)) throw new Error("Drive busy.");
    db.prepare("UPDATE capsule_drive_v1 SET leases=leases+? WHERE id=?").run(delta, id);
    return { id, identity: row.identity, delta };
  }

  function release(id: string, delta: number, deleted = 0) {
    return transaction((db) => db.prepare("UPDATE capsule_drive_v1 SET leases=leases-?, deleted=? WHERE id=?").run(delta, deleted, id));
  }

  function lease(id: string, mode: "destroy", run: (claim: DriveClaim) => Promise<void>): Promise<void>;
  function lease<T>(id: string, mode: "read" | "write", run: (claim: DriveClaim) => Promise<T>): Promise<T>;
  async function lease<T>(id: string, mode: "read" | "write" | "destroy", run: (claim: DriveClaim) => Promise<T>): Promise<T | undefined> {
    const claim = await transaction((db) => acquire(db, id, mode));
    if (!claim) return;
    let deleted = 0;
    try {
      const result = await run(claim);
      if (mode === "destroy") deleted = 1;
      return result;
    } finally {
      await release(id, claim.delta, deleted);
    }
  }

  async function provision(key: string, parent: string | null) {
    if (!key?.trim()) throw new Error("Missing drive idempotency key.");
    const request = digest([key]);
    const id = "capsule-" + randomUUID();
    const source = await transaction((db) => {
      const row = db.prepare("SELECT * FROM capsule_drive_v1 WHERE scope=? AND request=?").get(scope, request);
      if (row) {
        if (row.source !== parent || row.deleted) throw new Error("Drive key already used.");
        if (!row.identity) throw new Error(`Drive creation unresolved for ${row.id}. Reconcile before retrying.`);
        return String(row.id);
      }
      // Only a fresh fork needs its parent. Reserve the child and take the
      // parent read lease in the same transaction, after checking for replay.
      const claim = parent === null ? undefined : acquire(db, parent, "read");
      db.prepare("INSERT INTO capsule_drive_v1(id,scope,request,source) VALUES(?,?,?,?)").run(id, scope, request, parent);
      return claim;
    });
    if (typeof source === "string") return source;
    let sent = false;
    try {
      const identity = await backend.provision(id, source, () => {
        sent = true;
      });
      await transaction((db) => db.prepare("UPDATE capsule_drive_v1 SET identity=? WHERE id=?").run(identity, id));
      return id;
    } catch (error) {
      if (sent) throw new Error(`Drive creation unresolved for ${id}. Reconcile before retrying.`);
      await transaction((db) => db.prepare("DELETE FROM capsule_drive_v1 WHERE id=? AND identity IS NULL").run(id));
      throw error;
    } finally {
      if (source) await release(source.id, source.delta);
    }
  }

  return {
    create: (key) => provision(key, null),
    fork: async (source, key) => {
      if (!source) throw new Error("Missing drive source.");
      return provision(key, source);
    },
    withMount: <T>(id: string, run: (plan: Plan) => Promise<T>) => lease(id, "write", (claim) => backend.mount(claim, false, run)),
    withSnapshot: <T>(id: string, run: (plan: Plan) => Promise<T>) => lease(id, "read", (claim) => backend.mount(claim, true, run)),
    destroy: (id) => lease(id, "destroy", backend.destroy)
  };
}
