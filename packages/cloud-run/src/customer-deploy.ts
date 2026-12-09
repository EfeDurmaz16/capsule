import { readBoundedText } from "@capsule-sdk/core";
import { GoogleAuth } from "google-auth-library";
import { serviceBody } from "./cloud-run-adapter.js";
import { CloudRunClient } from "./cloud-run-client.js";

const scope = "https://www.googleapis.com/auth/cloud-platform";
const iamOrigin = "https://iamcredentials.googleapis.com";
export const runBase = "https://run.googleapis.com/v2";
const tokenLifetimeSeconds = 600;
export const numericId = /^[1-9][0-9]*$/;
export const locationId = /^[a-z][a-z0-9-]*[0-9]$/;
export const serviceId = /^[a-z](?:[a-z0-9-]{0,47}[a-z0-9])?$/;
const deterministicRejections = new Set([400, 401, 403, 404, 409, 412]);
const digestImage = /^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/;

interface AuthenticatedPrincipal {
  tenantId: string;
  subject: string;
}

export interface CustomerDeployGrant extends AuthenticatedPrincipal {
  id: string;
  operation: "service.deploy";
  expiresAtMs: number;
  projectNumber: string;
  location: string;
  serviceId: string;
  serviceAccountUniqueId: string;
  image: string;
}

export type CustomerDeployGrantClaim = AuthenticatedPrincipal & { grantId: string; serviceId: string };

interface CustomerDeployDependencies {
  /** Verify the backend session and return the authenticated tenant and subject. */
  authenticate(request: Request): Promise<AuthenticatedPrincipal | undefined>;
  /** Return a trusted, enrolled binding and atomically consume this one-use grant. */
  claimGrant(input: CustomerDeployGrantClaim): Promise<CustomerDeployGrant | undefined>;
  /** Server-owned transport, principally for loopback tests. */
  fetch?: typeof fetch;
  getBrokerAuthorization?: () => Promise<string | null>;
  now?: () => number;
  timeoutMs?: number;
}

type CustomerDeployResult = { status: "accepted" | "completed" | "failed" | "rejected" | "unknown" };

async function brokerAuthorization(): Promise<string | null> {
  const client = await new GoogleAuth({ scopes: [scope] }).getClient();
  return (await client.getRequestHeaders()).get("authorization");
}

export function withDeadline<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void task.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function mintLease(
  grant: Pick<CustomerDeployGrant, "serviceAccountUniqueId" | "expiresAtMs">,
  deps: Pick<CustomerDeployDependencies, "fetch" | "getBrokerAuthorization" | "timeoutMs">,
  now: () => number,
  cancellation?: AbortSignal
) {
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? 10_000);
  const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
  const authorization = await withDeadline((deps.getBrokerAuthorization ?? brokerAuthorization)(), signal);
  const startedAt = now();
  if (!authorization?.startsWith("Bearer ") || startedAt >= grant.expiresAtMs || signal.aborted) return;
  // The provider lease can outlive the application grant. The write fence enforces both expiries.
  const response = await (deps.fetch ?? fetch)(`${iamOrigin}/v1/projects/-/serviceAccounts/${grant.serviceAccountUniqueId}:generateAccessToken`, {
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify({ scope: [scope], lifetime: `${tokenLifetimeSeconds}s` }),
    redirect: "error",
    signal
  });
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  const result = await readBoundedText(response, 16 * 1024);
  if (result.truncation.truncated) return;
  const lease = JSON.parse(result.text) as { accessToken?: unknown; expireTime?: unknown } | null;
  const expireTime = typeof lease?.expireTime === "string" ? Date.parse(lease.expireTime) : Number.NaN;
  if (
    typeof lease?.accessToken !== "string" ||
    !/^[A-Za-z0-9._~+/=-]+$/.test(lease.accessToken) ||
    !Number.isFinite(expireTime) ||
    expireTime <= now() ||
    expireTime > startedAt + (tokenLifetimeSeconds + 30) * 1000
  )
    return;
  return { token: lease.accessToken, expireTime };
}

/** Internal server reference. Keep dependencies out of tenant-controlled input. */
export async function deployCustomerCloudRun(
  request: Request,
  input: { grantId: string; serviceId: string },
  deps: CustomerDeployDependencies
): Promise<CustomerDeployResult> {
  const now = deps.now ?? Date.now;
  const { grantId, serviceId: requestedService } = input;
  let dispatched = false;
  let responseStatus: number | undefined;
  try {
    if (typeof grantId !== "string" || !grantId || typeof requestedService !== "string" || !serviceId.test(requestedService)) return { status: "rejected" };
    const principal = await deps.authenticate(request);
    if (!principal?.tenantId || !principal.subject) return { status: "rejected" };
    const { tenantId, subject } = principal;
    const binding = await deps.claimGrant({ tenantId, subject, grantId, serviceId: requestedService });
    if (!binding) return { status: "rejected" };
    const grant = { ...binding };
    if (
      grant.id !== grantId ||
      grant.tenantId !== tenantId ||
      grant.subject !== subject ||
      grant.operation !== "service.deploy" ||
      grant.serviceId !== requestedService ||
      !Number.isFinite(grant.expiresAtMs) ||
      grant.expiresAtMs <= now() ||
      !numericId.test(grant.projectNumber) ||
      !numericId.test(grant.serviceAccountUniqueId) ||
      !locationId.test(grant.location) ||
      !digestImage.test(grant.image)
    )
      return { status: "rejected" };

    const lease = await mintLease(grant, deps, now);
    if (!lease) return { status: "rejected" };
    const parent = `projects/${grant.projectNumber}/locations/${grant.location}`;
    const createUrl = `${runBase}/${parent}/services?serviceId=${requestedService}`;
    const client = new CloudRunClient({
      projectId: grant.projectNumber,
      location: grant.location,
      baseUrl: runBase,
      accessToken: lease.token,
      requestTimeoutMs: deps.timeoutMs ?? 10_000,
      maxResponseBytes: 64 * 1024,
      fetch: async (url, init) => {
        if (
          dispatched ||
          String(url) !== createUrl ||
          init?.method !== "POST" ||
          init.signal?.aborted ||
          new Headers(init.headers).get("authorization") !== `Bearer ${lease.token}` ||
          now() >= Math.min(grant.expiresAtMs, lease.expireTime)
        )
          throw new Error("Cloud Run customer deploy was fenced.");
        dispatched = true;
        const response = await (deps.fetch ?? fetch)(url, { ...init, redirect: "error" });
        responseStatus = response.status;
        return response;
      }
    });
    const operation = await client.createService(requestedService, serviceBody({ name: requestedService, image: grant.image }, undefined));
    const operationPrefix = `${parent}/operations/`;
    if (
      !operation ||
      typeof operation.name !== "string" ||
      !operation.name.startsWith(operationPrefix) ||
      !/^[A-Za-z0-9_-]+$/.test(operation.name.slice(operationPrefix.length))
    )
      return { status: "unknown" };
    if (operation.done === true) return { status: operation.error ? "failed" : "completed" };
    // A follow-up observer needs its own read-only authority for this bound resource or operation.
    return { status: "accepted" };
  } catch {
    // Keep the provider's response, token and error causes on the server side of the boundary.
    const denied = responseStatus !== undefined && deterministicRejections.has(responseStatus);
    return { status: dispatched && !denied ? "unknown" : "rejected" };
  }
}
