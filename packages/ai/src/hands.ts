import type { FleetProvider } from "./fleet.js";
import type { HarnessSandboxSession } from "./harness-pool.js";

export type HandSize = "default" | "large";

export interface ProvidedHand {
  readonly id: string;
  readonly size: HandSize;
  readonly state: "running" | "lost";
  readonly started_ms: number;
  readonly nano_usd_per_hour: number;
}

export class HandProviderError extends Error {
  constructor(
    readonly code: "unknown" | "uncertain" | "unavailable" | "exhausted",
    readonly limit?: number,
    readonly handId?: string
  ) {
    super(`Hand provider: ${code}`);
  }
}

export interface HandProvider<T extends HarnessSandboxSession> {
  start(size: HandSize): Promise<ProvidedHand>;
  list(): Promise<ProvidedHand[]>;
  session(id: string): T;
  stop(id: string): Promise<void>;
  close(): Promise<void>;
}

interface Entry<T> {
  started: number;
  state: "pending" | ProvidedHand["state"];
  session?: T;
}

/**
 * Dedicate one fresh fleet to this process and Hand size. The caller configures
 * actual machine resources, the hourly rate and reconciliation for lost creates.
 * list() reports settled leases, not provider health. Retry stop(id) for lost
 * leases. Callers must finish using a session before stopping its Hand.
 */
export function createHandProvider<T extends HarnessSandboxSession>({
  provider,
  size,
  nanoUsdPerHour
}: {
  provider: FleetProvider<T>;
  size: HandSize;
  nanoUsdPerHour: number;
}): HandProvider<T> {
  if (size !== "default" && size !== "large") throw new TypeError("Invalid Hand size");
  if (!Number.isSafeInteger(nanoUsdPerHour) || nanoUsdPerHour < 0) throw new RangeError("Invalid hourly rate");
  const entries = new Map<string, Entry<T>>();
  let closed = false;

  function describe(id: string, entry: Entry<T>): ProvidedHand {
    return { id, size, state: entry.state === "running" ? "running" : "lost", started_ms: entry.started, nano_usd_per_hour: nanoUsdPerHour };
  }

  async function start(requested: HandSize): Promise<ProvidedHand> {
    if (closed || requested !== size) throw new HandProviderError("unavailable");
    if (entries.size >= provider.capacity) throw new HandProviderError("exhausted", provider.capacity);
    const id = "hand-" + crypto.randomUUID();
    const entry: Entry<T> = { started: Date.now(), state: "pending" };
    entries.set(id, entry);
    try {
      const value = await provider.getSandboxSession({ sandboxId: id });
      if (closed || value.id !== id || entry.state !== "pending") throw new HandProviderError("uncertain");
      entry.session = value;
      entry.state = "running";
      return describe(id, entry);
    } catch {
      // A create may have succeeded even if its response was lost.
      entry.state = "lost";
      throw new HandProviderError("uncertain", undefined, id);
    }
  }

  function session(id: string): T {
    const entry = entries.get(id);
    if (!entry) throw new HandProviderError("unknown");
    try {
      if (!closed && entry.state === "running" && entry.session?.id === id) return entry.session;
    } catch {
      // An adapter may read its ID from a provider handle. Never expose that error.
    }
    entry.state = "lost";
    throw new HandProviderError("uncertain");
  }

  async function stop(id: string): Promise<void> {
    const entry = entries.get(id);
    if (!entry) throw new HandProviderError("unknown");
    // Fence lookup before release, including while destroy is pending.
    entry.state = "lost";
    entry.session = undefined;
    try {
      await provider.release(id);
      entries.delete(id);
    } catch {
      throw new HandProviderError("uncertain");
    }
  }

  async function close(): Promise<void> {
    closed = true;
    const results = await Promise.allSettled(Array.from(entries.keys(), stop));
    if (results.some((result) => result.status === "rejected")) throw new HandProviderError("uncertain");
    try {
      await provider.close();
    } catch {
      throw new HandProviderError("uncertain");
    }
  }

  async function list(): Promise<ProvidedHand[]> {
    const result: ProvidedHand[] = [];
    for (const [id, entry] of entries) if (entry.state !== "pending") result.push(describe(id, entry));
    return result;
  }

  return { start, session, stop, list, close };
}
