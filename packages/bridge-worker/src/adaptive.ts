import { randomUUID } from "node:crypto";
import { VercelWorkerPreflightRefused, type vercelWorkerPool, type VercelWorkerRequest } from "./vercel-worker-pool.js";

type Pool = Pick<ReturnType<typeof vercelWorkerPool>, "reconcile" | "observe" | "release">;

export interface AdaptiveWorkerOptions {
  tenant: string;
  image: string;
  maxWorkers: number;
  ttlMs: number;
  /** Rolling horizon for distinct new checkouts. */
  windowMs: number;
  /** Grace before draining surplus capacity and parked executions. */
  idleMs: number;
  now?: () => number;
}

type ReleaseResult = "parked" | "draining" | "absent";

export type AdaptiveCheckout =
  | { status: "busy" | "pending" }
  | {
      status: "ready";
      source: "cold" | "warm" | "reused";
      id: string;
      expiresAtMs: number;
      /** Only park a quiescent sandbox for the exact same execution. */
      release(options?: { reuse?: boolean }): Promise<ReleaseResult>;
    };

interface Slot {
  request: VercelWorkerRequest;
  id?: string;
  execution?: string;
  phase: "pending" | "warm" | "active" | "parked" | "draining";
  idleSince: number;
  attempted: boolean;
}

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const valid = (s: string) => typeof s === "string" && s.trim().length > 0 && s.trim() === s;
const key = (slot: Slot) => slot.request.sandbox.idempotencyKey;
const expiry = (slot: Slot) => slot.request.requestedAtMs + slot.request.ttlMs;

/** One trusted scheduler, one tenant and one bound Vercel pool. No timer or speculative creates by default. */
export function adaptiveWorkerPool(pool: Pool, { tenant, image, maxWorkers, ttlMs, windowMs, idleMs, now = Date.now }: AdaptiveWorkerOptions) {
  if (!valid(tenant) || !valid(image) || ![maxWorkers, ttlMs, windowMs, idleMs].every(positive) || ttlMs > 45 * 60_000 || idleMs > ttlMs) {
    throw new Error("Invalid adaptive worker settings.");
  }

  const slots = new Set<Slot>();
  const demand = new Map<string, { at: number; spent: boolean }>();
  const counts = { cold: 0, warmHits: 0, reused: 0, prewarmAttempts: 0, drained: 0, failures: 0 };
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = 0;
  function time() {
    const value = now();
    if (!Number.isSafeInteger(value) || !Number.isSafeInteger(value + ttlMs) || value < last) throw new Error("Invalid adaptive worker clock.");
    return (last = value);
  }

  // Hold a slot through an unconfirmed create or delete. Serialize admission, checkout and
  // retirement, so two callers cannot both receive the same sandbox or spend the last permit.
  let tail = Promise.resolve();
  function serial<T>(action: () => Promise<T>): Promise<T> {
    const result = tail.then(action);
    tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  function forecast(at: number) {
    let remaining = 0;
    for (const [execution, event] of demand) {
      const weight = windowMs - (at - event.at);
      if (weight <= 0) demand.delete(execution);
      else remaining += weight;
    }
    return Math.ceil(remaining / windowMs);
  }

  function snapshot() {
    const phases = { pending: 0, warm: 0, active: 0, parked: 0, draining: 0 };
    for (const slot of slots) phases[slot.phase]++;
    return { closed, running: !!timer, targetWarm: closed ? 0 : forecast(time()), total: slots.size, ...phases, ...counts };
  }

  function reserve(execution?: string): Slot {
    const requestedAtMs = time();
    const slot: Slot = {
      request: { sandbox: { image, idempotencyKey: randomUUID() }, requestedAtMs, ttlMs },
      idleSince: requestedAtMs,
      attempted: false,
      execution,
      phase: "pending"
    };
    slots.add(slot);
    return slot;
  }

  async function drain(slot: Slot): Promise<"absent" | "draining"> {
    slot.phase = "draining";
    try {
      if ((await pool.release(key(slot))).status === "absent") {
        slots.delete(slot);
        counts.drained++;
        return "absent";
      }
    } catch {
      counts.failures++;
    }
    return "draining";
  }

  async function verify(slot: Slot) {
    const firstAttempt = !slot.attempted;
    slot.attempted = true;
    // Only an initial pending allocation can use reconcile (which might send a deferred create).
    // Re-check a known session via read-only observe before granting it again.
    try {
      const state = slot.phase === "pending" ? await pool.reconcile(slot.request) : await pool.observe(key(slot));
      if (state.status === "pending" && slot.phase === "pending") return false;
      if (
        state.status === "observed" &&
        valid(state.id) &&
        (!slot.id || slot.id === state.id) &&
        state.expiresAtMs === expiry(slot) &&
        time() < expiry(slot) &&
        !closed
      ) {
        slot.id = state.id;
        return true;
      }
    } catch (error) {
      counts.failures++;
      // Only a fresh controller-generated key can be forgotten without a provider drain.
      if (firstAttempt && error instanceof VercelWorkerPreflightRefused) slots.delete(slot);
      // A lost create reply is resolved only by reconciling this same durable pool key.
      if (slot.phase === "pending") return false;
    }
    await drain(slot);
    return false;
  }

  async function retire() {
    const at = closed ? 0 : time();
    const target = closed ? 0 : forecast(at);
    const spare = [...slots].filter((s) => s.execution === undefined && s.phase !== "draining" && expiry(s) > at);
    // Set iteration is oldest first. Retain the newest spare leases with the most TTL.
    const keep = new Set(spare.slice(spare.length - Math.min(target, spare.length)));
    for (const slot of slots) {
      if (slot.phase === "active") continue;
      if (closed || slot.phase === "draining" || expiry(slot) <= at || (at - slot.idleSince >= idleMs && !keep.has(slot))) await drain(slot);
    }
  }

  function acquire({ tenant: caller, execution }: { tenant: string; execution: string }): Promise<AdaptiveCheckout> {
    return serial<AdaptiveCheckout>(async () => {
      if (caller !== tenant || !valid(execution)) throw new Error("Invalid adaptive worker scope.");
      if (closed) throw new Error("Adaptive worker pool is closed.");
      await retire();
      if (closed) throw new Error("Adaptive worker pool is closed.");
      const existing = [...slots].find((s) => s.execution === execution);
      if (existing?.phase === "active" || existing?.phase === "draining") return { status: "busy" };
      // Only never-assigned spares are eligible for a new execution.
      const unused = [...slots].filter((s) => s.execution === undefined && s.phase !== "draining");
      const slot = existing ?? unused.find((s) => s.phase === "warm") ?? unused[0] ?? (slots.size < maxWorkers ? reserve(execution) : undefined);
      if (!slot) return { status: "busy" };
      slot.execution = execution;
      const source = slot.phase === "parked" ? "reused" : slot.phase === "warm" ? "warm" : "cold";
      if (!(await verify(slot)) || !slot.id) return { status: "pending" };
      const at = time();
      if (closed || at >= expiry(slot)) {
        await drain(slot);
        return { status: "pending" };
      }
      slot.phase = "active";
      if (source === "reused") counts.reused++;
      else {
        if (source === "cold") counts.cold++;
        else counts.warmHits++;
        forecast(at);
        if (!demand.has(execution)) {
          if (demand.size >= maxWorkers) demand.delete(demand.keys().next().value!);
          demand.set(execution, { at, spent: false });
        }
      }
      let released: Promise<ReleaseResult> | undefined;
      return {
        status: "ready",
        id: slot.id,
        source,
        expiresAtMs: expiry(slot),
        release({ reuse } = {}) {
          // A late duplicate release cannot retire a later holder of this slot.
          return (released ??= serial(async () => {
            if (reuse === true && !closed) {
              try {
                const at = time();
                if (at < expiry(slot)) {
                  slot.phase = "parked";
                  slot.idleSince = at;
                  return "parked" as const;
                }
              } catch {
                counts.failures++;
              }
            }
            return drain(slot);
          }));
        }
      };
    });
  }

  function tick(allowed: () => boolean) {
    return serial(async () => {
      await retire();
      if (!closed && allowed()) {
        let spare = [...slots].filter((s) => s.phase === "warm").length;
        for (const slot of slots) {
          if (closed || !allowed() || spare >= forecast(time())) break;
          if (slot.execution !== undefined || slot.phase !== "pending") continue;
          if (await verify(slot)) slot.phase = "warm";
          spare++;
        }
        // One speculative key at most per sampled checkout. Repeated ticks alone cannot
        // keep buying replacements after a provider failure or a short TTL.
        for (const event of demand.values()) {
          const at = time();
          if (closed || !allowed() || slots.size >= maxWorkers || spare >= forecast(at)) break;
          if (event.spent || at - event.at >= windowMs) continue;
          event.spent = true;
          counts.prewarmAttempts++;
          const slot = reserve();
          if (await verify(slot)) slot.phase = "warm";
          spare++;
        }
      }
      return snapshot();
    });
  }

  function reconcile({ prewarm = false }: { prewarm?: boolean } = {}) {
    return tick(() => prewarm === true);
  }

  function stop() {
    clearTimeout(timer);
    timer = undefined;
  }

  function start({ intervalMs, prewarm = false }: { intervalMs: number; prewarm?: boolean }) {
    if (closed || timer || !positive(intervalMs) || intervalMs > 2_147_483_647) throw new Error("Invalid adaptive worker loop.");
    function schedule() {
      const current = setTimeout(async () => {
        try {
          await tick(() => prewarm === true && timer === current);
        } catch {
          counts.failures++;
        }
        if (timer === current) schedule();
      }, intervalMs);
      timer = current;
      current.unref();
    }
    schedule();
    return stop;
  }

  function close() {
    closed = true;
    stop();
    return reconcile();
  }

  return { acquire, reconcile, snapshot, start, stop, close };
}
