import { createHarnessSandboxPool, type HarnessSandboxPool, type HarnessSandboxPoolOptions, type HarnessSandboxSession } from "./harness-pool.js";

export interface FleetOptions<T extends HarnessSandboxSession> extends Pick<HarnessSandboxPoolOptions<T>, "create" | "resume"> {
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
  const { capacity, costMicros, capabilities = [], create, resume } = options;
  if (typeof create !== "function" || (resume !== undefined && typeof resume !== "function")) throw new TypeError("Invalid fleet callbacks");
  if (!Number.isSafeInteger(costMicros) || costMicros < 0) throw new RangeError("Expected nonnegative integer costMicros");
  if (
    !Array.isArray(capabilities) ||
    new Set(capabilities).size !== capabilities.length ||
    [...capabilities].some((cap) => typeof cap !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(cap))
  ) {
    throw new TypeError("Invalid fleet capabilities");
  }
  return Object.freeze({
    name,
    capacity,
    costMicros,
    capabilities: Object.freeze([...capabilities]),
    ...createHarnessSandboxPool({ maxSessions: capacity, create, resume })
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
