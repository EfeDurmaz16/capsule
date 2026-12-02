import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export async function claimIntent(path: string, key: string, fingerprint: string, conflict: string) {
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
      throw new Error(conflict);
    }
    return { create: inserted.changes === 1, owner: row.owner };
  } finally {
    db.close();
  }
}

/** Read an existing sandbox ownership claim without reserving a new create. */
export async function sandboxIntentOwner(path: string, idempotencyKey: string): Promise<string | undefined> {
  const { DatabaseSync } = await import("node:sqlite");
  const { sha256 } = await import("./artifacts.js");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("SELECT owner FROM capsule_deploy_intents_v1 WHERE key=?").get(`sandbox:${sha256(idempotencyKey)}`);
    return typeof row?.owner === "string" ? row.owner : undefined;
  } finally {
    db.close();
  }
}
