import type { Capsule } from "./capsule.js";
import type { CapabilityPath } from "./capabilities.js";

export interface ProviderHealthSample {
  observedAtMs: number;
  /** Elapsed startup time, or null when the probe failed. */
  startupMs: number | null;
}

export interface ProviderHealthDecision {
  selected: string | null;
  targets: {
    id: string;
    reason: "missing-capability" | "unknown" | "stale" | "failed" | "slow" | "confirming" | "ready";
  }[];
}

/** Choose a target for new work only. The operator supplies equivalent targets in preference order. */
export function selectHealthyProvider(
  approved: readonly { id: string; capsule: Capsule; samples: readonly ProviderHealthSample[] }[],
  policy: { required: readonly CapabilityPath[]; nowMs: number; maxAgeMs: number; maxStartupMs: number }
): ProviderHealthDecision {
  const { required, nowMs, maxAgeMs, maxStartupMs } = policy;
  if (
    !approved.length ||
    approved.length > 64 ||
    !required.length ||
    required.length > 64 ||
    Array.from(required).some((path) => typeof path !== "string") ||
    !nonNegativeInteger(nowMs) ||
    !nonNegativeInteger(maxAgeMs) ||
    maxAgeMs === 0 ||
    !nonNegativeInteger(maxStartupMs) ||
    maxStartupMs === 0
  ) {
    throw new RangeError("Invalid provider health policy or target count.");
  }
  const seen = new Set<string>();
  const targets = approved.map(({ id, capsule, samples }) => {
    if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id) || seen.has(id)) {
      throw new Error("Expected unique provider target aliases.");
    }
    seen.add(id);
    const reason = required.every((path) => capsule.supportLevel(path) === "native")
      ? health(samples, nowMs, maxAgeMs, maxStartupMs)
      : ("missing-capability" as const);
    return { id, reason };
  });
  return { selected: targets.find((target) => target.reason === "ready")?.id ?? null, targets };
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// A single loss closes the route. Two distinct, fresh successes reopen it.
// Never count repeated reads of one observation as additional probes.
function health(
  samples: readonly ProviderHealthSample[],
  now: number,
  maxAge: number,
  maxStartup: number
): ProviderHealthDecision["targets"][number]["reason"] {
  if (samples.length > 2) throw new RangeError("Supply at most the two latest provider probes.");
  const latest = samples.at(-1);
  if (!latest || !nonNegativeInteger(latest.observedAtMs) || latest.observedAtMs > now) return "unknown";
  if (now - latest.observedAtMs > maxAge) return "stale";
  if (latest.startupMs === null) return "failed";
  if (!nonNegativeInteger(latest.startupMs)) return "unknown";
  if (latest.startupMs > maxStartup) return "slow";
  const previous = samples.at(-2);
  if (
    !previous ||
    !nonNegativeInteger(previous.observedAtMs) ||
    previous.observedAtMs >= latest.observedAtMs ||
    now - previous.observedAtMs > maxAge ||
    !nonNegativeInteger(previous.startupMs) ||
    previous.startupMs > maxStartup
  )
    return "confirming";
  return "ready";
}
