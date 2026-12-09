import { CloudRunClient } from "./cloud-run-client.js";
import { locationId, mintLease, numericId, runBase, serviceId, withDeadline } from "./customer-deploy.js";

export interface CloudRunWorkerIdentity {
  tenantId: string;
  workerId: string;
  sessionId: string;
  jobId: string;
  attemptId: string;
}

export interface CloudRunWorkerGrant extends CloudRunWorkerIdentity {
  projectNumber: string;
  location: string;
  serviceId: string;
  serviceUid: string;
  generation: string;
  serviceAccountUniqueId: string;
  expiresAtMs: number;
}

export interface CloudRunWorkerObserverOptions {
  /** Verify the incoming session. Never trust identity fields supplied in a request body. */
  authenticate(request: Request): Promise<CloudRunWorkerIdentity | undefined>;
  /** Consult the authoritative assignment and revocation state, including after restarts. */
  isCurrent(grant: Readonly<CloudRunWorkerGrant>): Promise<boolean>;
  /** Trusted backend hooks only. Defaults to ADC and the standard transport. */
  getBrokerAuthorization?: () => Promise<string | null>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export type CloudRunWorkerStatus = "ready" | "pending" | "failed" | "rejected" | "unknown";

const identityKeys = ["tenantId", "workerId", "sessionId", "jobId", "attemptId"] as const;
const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** Server only. Limit a worker to readiness for one existing Cloud Run service generation. */
export function createCloudRunWorkerObserver(
  binding: CloudRunWorkerGrant,
  options: CloudRunWorkerObserverOptions
): { observe(request: Request): Promise<CloudRunWorkerStatus>; revoke(): void } {
  const grant = Object.freeze({ ...binding });
  const deps = { ...options };
  const timeout = deps.timeoutMs ?? 10_000;
  const lifetime = grant.expiresAtMs - Date.now();
  if (
    !identityKeys.every((key) => nonblank(grant[key])) ||
    !nonblank(grant.serviceUid) ||
    ![grant.projectNumber, grant.generation, grant.serviceAccountUniqueId].every((id) => nonblank(id) && numericId.test(id)) ||
    !nonblank(grant.location) ||
    !locationId.test(grant.location) ||
    !nonblank(grant.serviceId) ||
    !serviceId.test(grant.serviceId) ||
    !Number.isSafeInteger(grant.expiresAtMs) ||
    lifetime <= 0 ||
    lifetime > 600_000 ||
    !Number.isSafeInteger(timeout) ||
    timeout < 1 ||
    timeout > 600_000
  )
    throw new Error("Invalid Cloud Run worker grant or deadline.");

  const name = `projects/${grant.projectNumber}/locations/${grant.location}/services/${grant.serviceId}`;
  const revoked = new AbortController();
  return {
    revoke() {
      revoked.abort();
    },
    async observe(request) {
      const remaining = grant.expiresAtMs - Date.now();
      if (remaining <= 0) return "rejected";
      const signal = AbortSignal.any([request.signal, revoked.signal, AbortSignal.timeout(Math.min(timeout, remaining))]);
      let expires = grant.expiresAtMs;
      const active = () => !signal.aborted && Date.now() < expires;
      const current = async () => active() && (await withDeadline(deps.isCurrent(grant), signal)) === true && active();
      let allowed = false;
      try {
        if (!active()) return "rejected";
        const worker = await withDeadline(deps.authenticate(request), signal);
        if (!worker || !identityKeys.every((key) => worker[key] === grant[key]) || !(await current())) return "rejected";
        allowed = true;
        const lease = await withDeadline(
          mintLease(
            grant,
            {
              ...deps,
              fetch: async (url, init) => {
                if (!(await current()) || !active() || init?.signal?.aborted) {
                  allowed = false;
                  throw new Error("Worker mint denied.");
                }
                return (deps.fetch ?? fetch)(url, init);
              }
            },
            Date.now,
            signal
          ),
          signal
        );
        if (!lease) return active() ? "unknown" : "rejected";
        expires = Math.min(expires, lease.expireTime);
        const client = new CloudRunClient({
          projectId: grant.projectNumber,
          location: grant.location,
          baseUrl: runBase,
          accessToken: lease.token,
          requestTimeoutMs: timeout,
          maxResponseBytes: 256 * 1024,
          fetch: async (url, init) => {
            if (
              String(url) !== `${runBase}/${name}` ||
              init?.method !== "GET" ||
              new Headers(init.headers).get("authorization") !== `Bearer ${lease.token}` ||
              !(await current()) ||
              !active() ||
              init.signal?.aborted
            ) {
              allowed = false;
              throw new Error("Worker read denied.");
            }
            return (deps.fetch ?? fetch)(url, { ...init, redirect: "error", signal: AbortSignal.any([signal, ...(init.signal ? [init.signal] : [])]) });
          }
        });
        const service = await withDeadline(client.getService(name), signal);
        if (
          !(await current()) ||
          !active() ||
          service?.name !== name ||
          service.uid !== grant.serviceUid ||
          service.generation !== grant.generation ||
          service.deleteTime
        )
          return "rejected";
        if (service.reconciling === true) return "pending";
        if (service.reconciling !== undefined && service.reconciling !== false) return "unknown";
        if (service.terminalCondition?.state === "CONDITION_FAILED") return "failed";
        if (service.observedGeneration !== grant.generation) return "pending";
        return service.terminalCondition?.state === "CONDITION_SUCCEEDED" ? "ready" : "unknown";
      } catch {
        return allowed && active() ? "unknown" : "rejected";
      }
    }
  };
}
