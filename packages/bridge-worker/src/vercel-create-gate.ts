import type { DatabaseSync } from "node:sqlite";

// Bound create RPCs, not the number of running sandboxes. Allow a crashed
// caller's permit to age out without ever resetting its lease's sent bit.
export const createDeadlineMs = 30_000;
const crashGraceMs = 5_000;
const maxCreates = 4;

export function reserveCreate(db: DatabaseSync, account: string, claim: string, now: number): boolean {
  db.exec(`CREATE TABLE IF NOT EXISTS capsule_vercel_creates_v1 (
    account TEXT NOT NULL, claim TEXT NOT NULL, untilMs INTEGER NOT NULL, PRIMARY KEY(account,claim)
  );
  CREATE TABLE IF NOT EXISTS capsule_vercel_cooldown_v1 (
    account TEXT PRIMARY KEY, untilMs INTEGER NOT NULL
  )`);
  const pause = db.prepare("SELECT untilMs FROM capsule_vercel_cooldown_v1 WHERE account=?").get(account);
  if (pause && Number(pause.untilMs) > now) return false;
  db.prepare("DELETE FROM capsule_vercel_creates_v1 WHERE account=? AND untilMs<=?").run(account, now);
  const active = db.prepare("SELECT count(*) AS n FROM capsule_vercel_creates_v1 WHERE account=?").get(account);
  if (Number(active?.n) >= maxCreates) return false;
  db.prepare("INSERT INTO capsule_vercel_creates_v1 VALUES (?,?,?)").run(account, claim, now + createDeadlineMs + crashGraceMs);
  return true;
}

export function finishCreate(db: DatabaseSync, account: string, claim: string) {
  db.prepare("DELETE FROM capsule_vercel_creates_v1 WHERE account=? AND claim=?").run(account, claim);
}

export function deferCreates(db: DatabaseSync, account: string, retryAfter: string | null, now: number) {
  const value = retryAfter?.trim() ?? "";
  const deadline = /^\d+$/.test(value) ? Math.min(Number.MAX_SAFE_INTEGER, now + Number(value) * 1000) : Date.parse(value);
  const until = Number.isFinite(deadline) ? Math.max(deadline, now) : now + 1000;
  db.prepare(
    `INSERT INTO capsule_vercel_cooldown_v1 VALUES (?,?)
    ON CONFLICT(account) DO UPDATE SET untilMs=max(untilMs,excluded.untilMs)`
  ).run(account, until);
}
