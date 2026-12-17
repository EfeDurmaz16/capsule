/** The caller owns this namespace and authorizes destruction of both resumed and new sessions. */
export interface HarnessSandboxSession {
  readonly id: string;
  destroy(): PromiseLike<void>;
}

export interface HarnessSandboxRequest {
  readonly sandboxId: string;
  /** Shared by concurrent lookups. Aborted by release or close. */
  readonly abortSignal: AbortSignal;
}

export interface HarnessSandboxPoolOptions<T extends HarnessSandboxSession> {
  readonly maxSessions: number;
  readonly create: (request: HarnessSandboxRequest) => Promise<T>;
  /** Return undefined only for a confirmed missing sandbox. All errors propagate. */
  readonly resume?: (request: HarnessSandboxRequest) => Promise<T | undefined>;
}

export interface HarnessSandboxPool<T extends HarnessSandboxSession> {
  /** Pass directly to HarnessAgent. Caller cancellation only stops waiting for the shared session. */
  getSandboxSession(request: { sandboxId: string; abortSignal?: AbortSignal }): Promise<T>;
  /** Destroy a session after all its turns finish. Retry if destruction failed. */
  release(sandboxId: string): Promise<void>;
  /** Permanently stop admission, then release every session. May be retried. */
  close(): Promise<void>;
}

interface Slot<T> {
  controller: AbortController;
  ready: Promise<T>;
  cleanup?: Promise<void>;
}

function validateId(id: string): void {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id)) throw new TypeError("Invalid sandbox ID");
}

async function waitFor<T>(ready: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return ready;
  signal.throwIfAborted();
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([ready, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort!);
  }
}

/**
 * One process, one trusted namespace. The bound includes pending lookups and failed cleanups.
 * Callers must authorize IDs before lookup and reconcile ambiguous provider failures by ID.
 */
export function createHarnessSandboxPool<T extends HarnessSandboxSession>(options: HarnessSandboxPoolOptions<T>): HarnessSandboxPool<T> {
  const { maxSessions, create, resume } = options;
  if (!Number.isSafeInteger(maxSessions) || maxSessions < 1) throw new RangeError("maxSessions must be a positive safe integer");
  const slots = new Map<string, Slot<T>>();
  let closed = false;

  async function acquire(request: HarnessSandboxRequest): Promise<T> {
    const { sandboxId, abortSignal } = request;
    abortSignal.throwIfAborted();
    let session = await resume?.(request);
    if (session === undefined) {
      abortSignal.throwIfAborted();
      session = await create(request);
    }
    // Do not destroy a foreign session returned by a misconfigured provider.
    if (session?.id !== sandboxId || typeof session.destroy !== "function") throw new Error("Provider returned an invalid or mismatched sandbox");
    return session;
  }

  async function getSandboxSession({ sandboxId, abortSignal }: { sandboxId: string; abortSignal?: AbortSignal }): Promise<T> {
    validateId(sandboxId);
    abortSignal?.throwIfAborted();
    if (closed) throw new Error("Sandbox pool is closed");
    let slot = slots.get(sandboxId);
    if (!slot) {
      if (slots.size >= maxSessions) throw new Error("Sandbox pool is at capacity");
      const controller = new AbortController();
      // Reserve before invoking provider code, including synchronous callbacks.
      const ready = Promise.resolve().then(() => acquire({ sandboxId, abortSignal: controller.signal }));
      slot = { controller, ready };
      slots.set(sandboxId, slot);
      void ready.catch(() => slots.delete(sandboxId));
    }
    slot.controller.signal.throwIfAborted();
    const session = await waitFor(slot.ready, abortSignal);
    abortSignal?.throwIfAborted();
    slot.controller.signal.throwIfAborted();
    if (session.id !== sandboxId) throw new Error("Sandbox ID changed during lookup");
    return session;
  }

  async function release(sandboxId: string): Promise<void> {
    validateId(sandboxId);
    const slot = slots.get(sandboxId);
    if (!slot) return;
    slot.cleanup ??= slot.ready
      .then(
        async (session) => {
          if (session.id !== sandboxId) throw new Error("Sandbox ID changed before cleanup");
          await session.destroy();
          slots.delete(sandboxId);
        },
        () => {
          // Acquisition failed. Its caller receives the lookup error and no session is owned.
        }
      )
      .catch((error: unknown) => {
        slot.cleanup = undefined;
        throw error;
      });
    slot.controller.abort();
    return slot.cleanup;
  }

  async function close(): Promise<void> {
    closed = true;
    const results = await Promise.allSettled(Array.from(slots.keys(), release));
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        "Sandbox cleanup failed"
      );
  }

  return { getSandboxSession, release, close };
}
