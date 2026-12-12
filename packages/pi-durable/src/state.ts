import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface Target {
  provider?: "docker" | "e2b" | "daytona";
  image: string;
}
export interface Identity {
  /** Host-only resolver. Never stored in a slot or passed to Docker. */
  apiKey?: (provider: "e2b" | "daytona") => string;
  stateDir: string;
  scope: string;
  conversationId: string;
}
export type WorkspaceOptions = Identity & Target;
export interface Slot extends Required<Target> {
  generation: number;
  sandboxId?: string;
}
interface State {
  active?: Slot;
  pending?: Slot;
  retired?: Slot;
  next: number;
  touched: number;
}

export function target({ provider = "docker", image }: Target): Required<Target> {
  if ((provider !== "docker" && provider !== "e2b" && provider !== "daytona") || typeof image !== "string" || !image.trim())
    throw new Error("Invalid workspace target");
  return { provider, image };
}

// Hold an OS-backed writer lock separately from committed routing metadata.
// Process death releases the lock without rolling back completed cutovers.
export function acquire({ scope, conversationId, stateDir, apiKey }: Identity) {
  if (![scope, conversationId].every((v) => typeof v === "string" && v.trim()) || !isAbsolute(stateDir))
    throw new Error("Expected scope, conversationId and an absolute stateDir");
  const key = (generation: number) =>
    createHash("sha256")
      .update(JSON.stringify([scope, conversationId, generation]))
      .digest("hex");
  const dir = join(stateDir, key(0));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new Error("Workspace state must be private");
  const lock = new DatabaseSync(join(dir, "lease.sqlite"));
  try {
    lock.exec("BEGIN IMMEDIATE");
  } catch {
    lock.close();
    throw new Error("Workspace busy or lease unavailable");
  }
  let db: DatabaseSync | undefined;
  function release() {
    try {
      db?.close();
    } finally {
      lock.close();
    }
  }
  try {
    const store = (db = new DatabaseSync(join(dir, "route.sqlite")));
    store.exec("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS route(id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
    const row = store.prepare("SELECT data FROM route WHERE id=1").get();
    const state: State = row ? JSON.parse(String(row.data)) : { next: 0, touched: 0 };
    const save = () => store.prepare("INSERT OR REPLACE INTO route VALUES(1,?)").run(JSON.stringify(state));
    return {
      apiKey,
      state,
      save,
      release,
      params(slot: Slot) {
        const id = key(slot.generation);
        return { image: slot.image, key: id, sandboxStatePath: join(dir, id + ".state"), existingId: slot.sandboxId };
      }
    };
  } catch (error) {
    release();
    throw error;
  }
}

// Only a confirmed teardown of a new sandbox permits forgetting a failed route.
export class ProvisioningRolledBack extends Error {}
