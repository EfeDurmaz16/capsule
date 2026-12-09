import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { sandboxIntentOwner } from "@capsule-sdk/core";
import { sandboxInspectFormat, type DockerAdapterOptions } from "./docker-adapter.js";
import { runDocker } from "./docker-cli.js";
import { dockerWorkerKey, dockerWorkerPool } from "./worker-lease.js";

export interface DockerWarmPoolOptions {
  /** A private file dedicated to this pool, shared by its controllers on one host. */
  sandboxStatePath: string;
  engineId: string;
  tenant: string;
  image: string;
  capacity: number;
  /** Lifetime from the initial reservation, including idle time. */
  ttlMs: number;
}

type Slot = { id?: string; key: string; started: number; state: "starting" | "idle" | "claimed" | "draining" };

/** A fixed ceiling on all slots, including creates in flight and unconfirmed removals. */
export function dockerWarmPool(options: DockerWarmPoolOptions, adapter: DockerAdapterOptions = {}) {
  const { sandboxStatePath, engineId, tenant, image, capacity, ttlMs } = options;
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 1000) throw new Error("Invalid Docker pool capacity.");
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 86_400_000) throw new Error("Invalid Docker pool lifetime.");
  if (!/^[^\s-]\S*@sha256:[0-9a-f]{64}$/.test(image)) throw new Error("A pinned Docker image digest is required.");
  if (!engineId?.trim() || !tenant?.trim()) throw new Error("A tenant and Docker Engine ID are required.");
  const limits = adapter.sandboxLimits ? { ...adapter.sandboxLimits } : undefined;
  const host = { ...adapter, sandboxLimits: limits };
  const config = JSON.stringify([engineId, tenant, image, capacity, ttlMs, ...(limits ? [limits.cpu, limits.memoryMb, limits.pids] : [])]);
  const binding = { sandboxStatePath, engineId, owner: { job: tenant }, policy: { network: { mode: "none" as const } } };
  const workers = dockerWorkerPool(binding, { ...host, pull: "never" });
  const runner = host.runner ?? runDocker;

  // No Docker I/O under the lock. Keep the binding even when the last slot is removed.
  async function transaction<T>(fn: (db: DatabaseSync) => T) {
    const { DatabaseSync } = await import("node:sqlite");
    mkdirSync(dirname(sandboxStatePath), { recursive: true });
    const db = new DatabaseSync(sandboxStatePath);
    try {
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS capsule_warm_config_v1 (id INTEGER PRIMARY KEY, config TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS capsule_warm_slots_v1 (key TEXT PRIMARY KEY, started INTEGER NOT NULL, state TEXT NOT NULL, id TEXT, dispatched INTEGER NOT NULL DEFAULT 0)`);
      db.prepare("INSERT OR IGNORE INTO capsule_warm_config_v1 VALUES(1, ?)").run(config);
      if (db.prepare("SELECT config FROM capsule_warm_config_v1 WHERE id=1").get()?.config !== config)
        throw new Error("Docker warm pool binding changed. Use a dedicated state file.");
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } finally {
      db.close();
    }
  }

  const slots = (db: DatabaseSync) => db.prepare("SELECT * FROM capsule_warm_slots_v1 ORDER BY started, key").all() as Slot[];
  function reserve(db: DatabaseSync, state: "starting" | "claimed"): Slot {
    const slot = { key: randomUUID(), started: Date.now(), state };
    db.prepare("INSERT INTO capsule_warm_slots_v1 (key,started,state) VALUES (?, ?, ?)").run(slot.key, slot.started, state);
    return slot;
  }

  async function observe(slot: Slot) {
    // Docker creates anonymous volumes for image VOLUME instructions. They survive rm -f.
    const base = await runner(["image", "inspect", "--format", '{{.Id}} {{if index .Config "Volumes"}}1{{else}}0{{end}}', image], { timeoutMs: 10000 });
    if (base.exitCode !== 0 || base.timedOut || !/^sha256:[0-9a-f]{64} 0$/.test(base.stdout.trim())) {
      throw new Error("Expected a local Docker image without volumes.");
    }
    // Record the only effect that can allocate capacity, immediately before dispatch. This
    // fences late creates if a concurrent scale-down already retired the reservation.
    return dockerWorkerPool(binding, {
      ...host,
      pull: "never",
      runner: async (args, opts) => {
        if (args[0] === "create") {
          const sent = await transaction((db) =>
            db
              .prepare("UPDATE capsule_warm_slots_v1 SET dispatched=1 WHERE key=? AND state IN ('starting','claimed') AND dispatched=0 AND started+?>?")
              .run(slot.key, ttlMs, Date.now())
          );
          if (!sent.changes) throw new Error("Docker worker reservation is no longer available.");
        }
        return runner(args, opts);
      }
    }).provision({
      sandbox: { name: "capsule-warm-" + slot.key, image, idempotencyKey: slot.key },
      requestedAtMs: slot.started,
      ttlMs
    });
  }

  // A completed prefill already pinned the full container ID. Check it directly rather than
  // repeating the create-intent recovery path (four engine probes and a label search).
  async function checkout(slot: Slot) {
    const id = slot.id;
    if (!id || !/^[a-f0-9]{64}$/.test(id)) throw new Error("Missing warm worker identity.");
    const [engine, inspected, owner] = await Promise.all([
      runner(["info", "--format", "{{.ID}}"], { timeoutMs: 5000 }),
      runner(["inspect", "--type", "container", "--format", sandboxInspectFormat, id], { timeoutMs: 20000 }),
      sandboxIntentOwner(sandboxStatePath, dockerWorkerKey(engineId, tenant, slot.key))
    ]);
    if (engine.exitCode || engine.timedOut || engine.stdout.trim() !== engineId) throw new Error("Worker Docker Engine changed.");
    const result: unknown = inspected.exitCode || inspected.timedOut ? null : JSON.parse(inspected.stdout);
    if (
      !owner ||
      !Array.isArray(result) ||
      result[0] !== id ||
      result[1] !== "/capsule-warm-" + slot.key ||
      result[2] !== image ||
      result[3] !== "running" ||
      result[5] !== owner
    )
      throw new Error("Docker warm worker ownership or state is unresolved.");
    return { id, expiresAtMs: slot.started + ttlMs };
  }

  async function remove(key: string) {
    // A failed preflight can strand a reservation before there is a lease to release.
    const pending = await transaction((db) => db.prepare("SELECT dispatched FROM capsule_warm_slots_v1 WHERE key=? AND state='draining'").get(key));
    if (pending?.dispatched) await workers.release(key);
    await transaction((db) => db.prepare("DELETE FROM capsule_warm_slots_v1 WHERE key=? AND state='draining'").run(key));
  }

  async function release(key: string) {
    const owned = await transaction((db) =>
      db.prepare("UPDATE capsule_warm_slots_v1 SET state='draining' WHERE key=? AND state IN ('claimed','draining')").run(key)
    );
    if (owned.changes) await remove(key);
  }

  return {
    /** Atomically consume one idle slot or start cold. At capacity, leave the job queued. */
    async acquire() {
      const reservation = await transaction((db) => {
        const all = slots(db);
        const idle = all.find((s) => s.state === "idle" && s.started + ttlMs > Date.now());
        if (idle) {
          db.prepare("UPDATE capsule_warm_slots_v1 SET state='claimed' WHERE key=?").run(idle.key);
          return { slot: idle, warm: true };
        }
        return all.length < capacity ? { slot: reserve(db, "claimed"), warm: false } : undefined;
      });
      if (!reservation) return undefined;
      const { slot, warm } = reservation;
      try {
        // Re-observe the exact engine, owner, running state and immutable image before checkout.
        // Required resource controls use adapter recovery to recheck effective kernel limits.
        const { id, expiresAtMs } = await (warm && !limits ? checkout(slot) : observe(slot));
        const active = await transaction((db) => db.prepare("SELECT state FROM capsule_warm_slots_v1 WHERE key=?").get(slot.key));
        if (active?.state !== "claimed" || Date.now() >= expiresAtMs) throw new Error("Docker worker expired during checkout.");
        return { id, expiresAtMs, warm, key: slot.key };
      } catch (cause) {
        // A failed checkout can never return to idle. Retry uncertain cleanup on subsequent ticks.
        await transaction((db) => db.prepare("UPDATE capsule_warm_slots_v1 SET state='draining' WHERE key=?").run(slot.key));
        throw cause;
      }
    },
    release,
    /** Tick on startup and periodically. Zero drains idle workers, preserving active checkouts until release or expiry. */
    async reconcile(target: number) {
      if (!Number.isSafeInteger(target) || target < 0 || target > capacity) throw new Error("Invalid idle target.");
      const retiring = await transaction((db) => {
        let kept = 0;
        const retired: string[] = [];
        for (const slot of slots(db)) {
          if (slot.state !== "draining" && slot.started + ttlMs > Date.now()) {
            if (slot.state === "claimed") continue;
            if (kept < target) {
              kept++;
              continue;
            }
          }
          db.prepare("UPDATE capsule_warm_slots_v1 SET state='draining' WHERE key=?").run(slot.key);
          retired.push(slot.key);
        }
        return retired;
      });
      const errors: unknown[] = [];
      for (const key of retiring) await remove(key).catch((error) => errors.push(error));
      const starting = await transaction((db) => {
        const all = slots(db);
        const pending = all.filter((slot) => slot.state === "starting");
        const desired = Math.min(target - pending.length - all.filter((s) => s.state === "idle").length, capacity - all.length);
        for (let i = 0; i < desired; i++) pending.push(reserve(db, "starting"));
        return pending;
      });
      for (const slot of starting) {
        try {
          const { id } = await observe(slot);
          await transaction((db) => db.prepare("UPDATE capsule_warm_slots_v1 SET state='idle', id=? WHERE key=? AND state='starting'").run(id, slot.key));
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "Docker warm pool reconciliation incomplete.");
    }
  };
}
