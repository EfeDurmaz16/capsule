import { createHarnessSandboxPool, type HarnessSandboxPool, type HarnessSandboxPoolOptions, type HarnessSandboxSession } from "./harness-pool.js";

export interface FleetOptions<T extends HarnessSandboxSession> extends Pick<HarnessSandboxPoolOptions<T>, "create" | "resume"> {
  readonly reconcile?: (sandboxId: string) => Promise<boolean>;
  readonly capacity: number;
  readonly capabilities?: readonly string[];
  readonly costMicros: number;
}

export interface FleetProvider<T extends HarnessSandboxSession> extends HarnessSandboxPool<T> {
  readonly name: "local" | "vercel" | "daytona";
  readonly capacity: number;
  readonly capabilities: readonly string[];
  readonly costMicros: number;
}

function provider<T extends HarnessSandboxSession>(name: FleetProvider<T>["name"], options: FleetOptions<T>): FleetProvider<T> {
  const { capacity, costMicros, capabilities = [], create, resume, reconcile } = options;
  if (typeof create !== "function" || [resume, reconcile].some((cb) => cb !== undefined && typeof cb !== "function"))
    throw new TypeError("Invalid fleet callbacks");
  if (!Number.isSafeInteger(costMicros) || costMicros < 0) throw new RangeError("Expected nonnegative integer costMicros");
  if (
    !Array.isArray(capabilities) ||
    new Set(capabilities).size !== capabilities.length ||
    [...capabilities].some((cap) => typeof cap !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(cap))
  ) {
    throw new TypeError("Invalid fleet capabilities");
  }
  // Keep a failed create in the same capacity and cleanup accounting as a
  // live lease. Never expose this placeholder or destroy a mismatched session.
  const failed = Symbol();
  const pool = createHarnessSandboxPool<T | (HarnessSandboxSession & { [failed]: unknown })>({
    maxSessions: capacity,
    resume,
    async create(request) {
      const id = request.sandboxId;
      try {
        const session = await create(request);
        if (session?.id !== id || typeof session.destroy !== "function") throw new Error("Invalid created sandbox");
        return session;
      } catch (error) {
        return {
          id,
          [failed]: error,
          async destroy() {
            if ((await reconcile?.(id)) !== true) throw new Error("Unconfirmed sandbox cleanup");
          }
        };
      }
    }
  });
  return Object.freeze({
    name,
    capacity,
    costMicros,
    capabilities: Object.freeze([...capabilities]),
    ...pool,
    async getSandboxSession(request: Parameters<typeof pool.getSandboxSession>[0]) {
      const session = await pool.getSandboxSession(request);
      if (failed in session) throw session[failed];
      return session;
    }
  });
}

export function local<T extends HarnessSandboxSession>(options: Omit<FleetOptions<T>, "costMicros"> & { costMicros?: number }): FleetProvider<T> {
  const { costMicros = 0 } = options;
  return provider("local", { ...options, costMicros });
}

export function vercel<T extends HarnessSandboxSession>(options: FleetOptions<T>): FleetProvider<T> {
  return provider("vercel", options);
}

export function daytona<T extends HarnessSandboxSession>(options: FleetOptions<T>): FleetProvider<T> {
  return provider("daytona", options);
}

export { createHandProvider, HandProviderError, type HandProvider, type HandSize, type ProvidedHand } from "./hands.js";
