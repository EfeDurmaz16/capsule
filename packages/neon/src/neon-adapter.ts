import {
  type AdapterContext,
  AdapterExecutionError,
  CleanupFailureError,
  PartialEffectsError,
  PendingOperationError,
  UnknownOutcomeError,
  resourceLocator,
  type PartialEffects,
  type CapsuleAdapter,
  type CapabilityMap,
  providerErrorStatus,
  providerRuntimeMetadata,
  type CreateDatabaseBranchSpec,
  type DatabaseBranch,
  type ResetDatabaseBranch,
  type DeletedDatabaseBranch,
  type DeleteDatabaseBranchSpec,
  type ResetDatabaseBranchSpec
} from "@capsule-sdk/core";
import { NeonClient, type NeonClientOptions } from "./neon-client.js";

export interface NeonAdapterOptions extends NeonClientOptions {
  databaseName?: string;
  roleName?: string;
  pooled?: boolean;
  createEndpoint?: boolean;
  /** When a create spec supplies ttlMs, require Neon to schedule automatic deletion. */
  branchExpiration?: "native";
}

interface NeonOperation {
  id: string;
  action?: string;
  status?: string;
}

interface NeonBranchResponse {
  branch: {
    id: string;
    name: string;
    project_id?: string;
    parent_id?: string;
    current_state?: string;
    pending_state?: string;
    expires_at?: string | null;
  };
  endpoints?: Array<{ id: string; host?: string; type?: string }>;
  operations?: NeonOperation[];
}

// Neon branch mutations return immediately with background operations. A branch is ready only when its
// current state is ready, no pending state is set and every returned operation reached a non-failed
// terminal status (EDGE-04). Operation statuses: scheduling, running, finished, failed, error,
// cancelling, cancelled, skipped.
const settledOperationStatuses = new Set(["finished", "skipped", "cancelled"]);
const failedOperationStatuses = new Set(["failed", "error"]);

interface BranchProgress {
  phase: "ready" | "in-progress" | "failed";
  currentState?: string;
  pendingState?: string;
  operationIds: string[];
  pendingOperationIds: string[];
  failedOperationIds: string[];
}

function branchProgress(response: NeonBranchResponse): BranchProgress {
  const operations = response.operations ?? [];
  const pendingOperationIds = operations
    .filter((operation) => !settledOperationStatuses.has(operation.status ?? "") && !failedOperationStatuses.has(operation.status ?? ""))
    .map((operation) => operation.id);
  const failedOperationIds = operations.filter((operation) => failedOperationStatuses.has(operation.status ?? "")).map((operation) => operation.id);
  const currentState = response.branch.current_state;
  const pendingState = response.branch.pending_state;
  const phase =
    currentState === "failed" || failedOperationIds.length > 0
      ? "failed"
      : currentState === "ready" && !pendingState && pendingOperationIds.length === 0
        ? "ready"
        : "in-progress";
  return { phase, currentState, pendingState, operationIds: operations.map((operation) => operation.id), pendingOperationIds, failedOperationIds };
}

function progressMetadata(progress: BranchProgress): Record<string, unknown> {
  return {
    currentState: progress.currentState,
    ...(progress.pendingState ? { pendingState: progress.pendingState } : {}),
    ...(progress.operationIds.length > 0 ? { operationIds: progress.operationIds } : {}),
    ...(progress.pendingOperationIds.length > 0 ? { pendingOperationIds: progress.pendingOperationIds } : {}),
    ...(progress.failedOperationIds.length > 0 ? { failedOperationIds: progress.failedOperationIds } : {})
  };
}

interface NeonConnectionUriResponse {
  uri?: string;
  connection_uri?: string;
}

const provider = "neon";
const adapter = "neon";
const adapterVersion = "0.1.1";
const providerApiVersion = "v2";

function isNeonResourceId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value);
}

export const neonCapabilities: CapabilityMap = {
  database: {
    branchCreate: "native",
    branchDelete: "native",
    branchReset: "native",
    connectionString: "native",
    migrate: "unsupported",
    snapshot: "unsupported",
    restore: "unsupported"
  },
  preview: {
    create: "unsupported",
    destroy: "unsupported",
    status: "unsupported",
    logs: "unsupported",
    urls: "unsupported",
    ttl: "unsupported",
    cleanup: "unsupported"
  }
};

function expirationTimestamp(ttlMs: number | undefined, now: Date): string | undefined {
  if (ttlMs === undefined) return undefined;
  const maxTtlMs = 30 * 24 * 60 * 60 * 1000;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > maxTtlMs) {
    throw new AdapterExecutionError("Neon native branch expiration requires ttlMs between 1000 and 2592000000 milliseconds.");
  }
  // Neon accepts second-level precision. Rounding down keeps the schedule within the requested TTL.
  const expiresAt = new Date(Math.floor((now.getTime() + ttlMs) / 1000) * 1000);
  return expiresAt.toISOString().replace(".000Z", "Z");
}

function createBranchBody(spec: CreateDatabaseBranchSpec, options: NeonAdapterOptions, expiresAt?: string) {
  return {
    branch: {
      name: spec.name,
      ...(spec.parent ? { parent_id: spec.parent } : {}),
      ...(expiresAt === undefined ? {} : { expires_at: expiresAt })
    },
    ...(options.createEndpoint === false
      ? {}
      : {
          endpoints: [{ type: "read_write" }]
        })
  };
}

function resetBranchBody(spec: ResetDatabaseBranchSpec) {
  const sourceBranchId = spec.sourceBranchId ?? spec.parent;
  if (!sourceBranchId) {
    throw new AdapterExecutionError("Neon branch reset requires sourceBranchId or parent.");
  }
  if (sourceBranchId === spec.branchId && !spec.pointInTime && !spec.sourceLsn) {
    throw new AdapterExecutionError("Neon self-restore requires pointInTime or sourceLsn.");
  }
  if (sourceBranchId === spec.branchId && !spec.preserveUnderName) {
    throw new AdapterExecutionError("Neon self-restore requires preserveUnderName so the previous branch state can be retained.");
  }
  return {
    source_branch_id: sourceBranchId,
    ...(spec.pointInTime ? { source_timestamp: spec.pointInTime } : {}),
    ...(spec.sourceLsn ? { source_lsn: spec.sourceLsn } : {}),
    ...(spec.preserveUnderName ? { preserve_under_name: spec.preserveUnderName } : {})
  };
}

function neonReceiptMetadata(metadata: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...providerRuntimeMetadata({ providerApiVersion, adapterVersion }),
    ...metadata
  };
}

async function getConnectionString(client: NeonClient, project: string, branchId: string, options: NeonAdapterOptions): Promise<string | undefined> {
  if (!options.databaseName || !options.roleName) {
    return undefined;
  }
  const response = await client.request<NeonConnectionUriResponse>({
    path: `/projects/${encodeURIComponent(project)}/connection_uri`,
    query: {
      branch_id: branchId,
      database_name: options.databaseName,
      role_name: options.roleName,
      pooled: options.pooled
    }
  });
  return response.uri ?? response.connection_uri;
}

/**
 * Requests deletion of a branch created by this call after a later step failed (EDGE-06b). An accepted
 * request or already absent branch lets the caller rethrow the primary error unchanged. A failed or unresolved delete throws
 * a structured error that keeps the primary error, the created branch locator and the cleanup outcome.
 */
async function cleanupCreatedBranch(
  client: NeonClient,
  project: string,
  branchId: string,
  primaryError: unknown,
  failure: "connection URI retrieval failed" | "expiration verification failed"
): Promise<"accepted" | "absent"> {
  const branch = resourceLocator({ provider, kind: "branch", nativeId: branchId, scope: { project } });
  try {
    await client.request<unknown>({
      method: "DELETE",
      path: `/projects/${encodeURIComponent(project)}/branches/${encodeURIComponent(branchId)}`,
      query: { hard_delete: true }
    });
    return "accepted";
  } catch (cleanupError) {
    if (providerErrorStatus(cleanupError) === 404) return "absent";
    const unresolved = cleanupError instanceof UnknownOutcomeError;
    const effects: PartialEffects = {
      operation: "database.branchCreate",
      outcome: "failed",
      resources: [branch],
      primaryError,
      cleanup: { status: unresolved ? "unknown" : "failed", resources: [branch], residual: [branch], error: cleanupError }
    };
    const detail = `Neon branch ${branchId} in project ${project} was created, ${failure}, and deleting the branch ${
      unresolved ? "did not confirm" : "failed"
    }; the branch may still exist.`;
    if (unresolved) throw new PartialEffectsError(detail, effects);
    throw new CleanupFailureError(detail, { project, branchId, error: cleanupError }, primaryError, effects);
  }
}

async function confirmBranchDeletion(client: NeonClient, spec: DeleteDatabaseBranchSpec, path: string, response: NeonBranchResponse): Promise<void> {
  const branch = response?.branch;
  const operations = response?.operations;
  const resource = resourceLocator({ provider, kind: "branch", nativeId: spec.branchId, scope: { project: spec.project } });
  const pending = (state: string, cause?: unknown) =>
    new PendingOperationError("Neon branch removal has not been confirmed.", { operation: "database.branchDelete", resource, state }, cause);
  if (branch?.id !== spec.branchId || (branch.project_id !== undefined && branch.project_id !== spec.project) || !Array.isArray(operations)) {
    throw pending("unverified_delete_response");
  }
  const failed = operations.find((operation) => failedOperationStatuses.has(operation?.status ?? "") || operation?.status === "cancelled");
  if (failed) throw new AdapterExecutionError("Neon branch deletion failed.", { resource, operationId: failed.id, status: failed.status });
  if (operations.some((operation) => !operation || !settledOperationStatuses.has(operation.status ?? ""))) {
    throw pending("operations_pending");
  }
  try {
    await client.request<NeonBranchResponse>({ path });
  } catch (error) {
    if (providerErrorStatus(error) === 404) return;
    throw pending("observation_failed", error);
  }
  throw pending("branch_still_visible");
}

export function neon(options: NeonAdapterOptions = {}): CapsuleAdapter {
  const getClient = () => new NeonClient(options);
  return {
    name: adapter,
    provider,
    capabilities: neonCapabilities,
    raw: { baseUrl: options.baseUrl ?? "https://console.neon.tech/api/v2" },
    database: {
      branch: {
        create: async (spec: CreateDatabaseBranchSpec, context: AdapterContext): Promise<DatabaseBranch> => {
          const client = getClient();
          const startedAt = new Date();
          const requestedExpiration = options.branchExpiration === "native" ? expirationTimestamp(spec.ttlMs, startedAt) : undefined;
          if (requestedExpiration !== undefined && !isNeonResourceId(spec.project)) {
            throw new AdapterExecutionError("Neon native expiration requires a valid project ID.");
          }
          const branchesPath = `/projects/${encodeURIComponent(spec.project)}/branches`;
          const response = await client.request<NeonBranchResponse>({
            method: "POST",
            path: branchesPath,
            body: createBranchBody(spec, options, requestedExpiration)
          });
          if (requestedExpiration !== undefined) {
            const created = response?.branch;
            const hasBranchId = isNeonResourceId(created?.id);
            if (!hasBranchId || created.name !== spec.name || (created.project_id !== undefined && created.project_id !== spec.project)) {
              throw new PartialEffectsError("Neon returned an unverified branch identity after creation; automatic cleanup was not attempted.", {
                operation: "database.branchCreate",
                outcome: "unknown",
                // Actionable locators can become preview cleanup targets. The reported identity here is unproven.
                resources: [],
                cleanup: { status: "not-attempted" }
              });
            }
            try {
              const observation = await client.request<NeonBranchResponse>({
                path: `${branchesPath}/${encodeURIComponent(created.id)}`
              });
              const observed = observation?.branch?.expires_at;
              if (
                observation?.branch?.id !== created.id ||
                (observation.branch.project_id !== undefined && observation.branch.project_id !== spec.project) ||
                typeof observed !== "string" ||
                !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.0+)?(?:Z|[+-]\d{2}:\d{2})$/.test(observed) ||
                Date.parse(observed) !== Date.parse(requestedExpiration)
              ) {
                throw new AdapterExecutionError("Neon did not confirm the requested branch expiration.", {
                  project: spec.project,
                  branchId: created.id,
                  expiresAt: requestedExpiration
                });
              }
            } catch (error) {
              const cleanup = await cleanupCreatedBranch(client, spec.project, created.id, error, "expiration verification failed");
              if (cleanup === "accepted") {
                const branch = resourceLocator({ provider, kind: "branch", nativeId: created.id, scope: { project: spec.project } });
                throw new PartialEffectsError(
                  "Neon did not confirm the requested branch expiration. Cleanup was requested; branch removal has not been observed.",
                  {
                    operation: "database.branchCreate",
                    outcome: "failed",
                    resources: [branch],
                    primaryError: error,
                    cleanup: { status: "pending", resources: [branch], residual: [branch] }
                  }
                );
              }
              throw error;
            }
          }
          let connectionString: string | undefined;
          try {
            connectionString = await getConnectionString(client, spec.project, response.branch.id, options);
          } catch (error) {
            await cleanupCreatedBranch(client, spec.project, response.branch.id, error, "connection URI retrieval failed");
            throw error;
          }
          const progress = branchProgress(response);
          const status: DatabaseBranch["status"] = progress.phase === "ready" ? "ready" : progress.phase === "failed" ? "failed" : "creating";
          const receipt = context.receipts
            ? context.createReceipt({
                type: "database.branch.create",
                capabilityPath: "database.branchCreate",
                startedAt,
                policy: {
                  decision: "allowed",
                  applied: context.policy,
                  notes: [
                    "Neon branch creation is native.",
                    connectionString
                      ? "Connection URI retrieved from Neon API."
                      : "Connection URI not requested; configure databaseName and roleName to retrieve it.",
                    ...(status === "creating" ? ["Neon is still running branch operations; the branch is creating, not ready."] : []),
                    ...(requestedExpiration === undefined ? [] : ["Neon confirmed the expiration schedule. Branch removal has not been observed."])
                  ]
                },
                resource: {
                  id: response.branch.id,
                  name: response.branch.name,
                  status
                },
                metadata: neonReceiptMetadata({
                  ...progressMetadata(progress),
                  parent: response.branch.parent_id,
                  endpointIds: response.endpoints?.map((endpoint) => endpoint.id),
                  ttlMs: spec.ttlMs,
                  ...(requestedExpiration === undefined ? {} : { expiresAt: requestedExpiration }),
                  labels: spec.labels
                })
              })
            : undefined;
          return {
            id: response.branch.id,
            provider,
            project: spec.project,
            name: response.branch.name,
            parent: response.branch.parent_id,
            connectionString,
            status,
            ...(requestedExpiration === undefined ? {} : { expiresAt: requestedExpiration }),
            receipt
          };
        },
        delete: async (spec: DeleteDatabaseBranchSpec, context: AdapterContext): Promise<DeletedDatabaseBranch> => {
          if (!isNeonResourceId(spec.project) || !isNeonResourceId(spec.branchId)) {
            throw new AdapterExecutionError("Neon branch cleanup requires a valid project ID and branch ID.");
          }
          const client = getClient();
          const startedAt = new Date();
          const path = `/projects/${encodeURIComponent(spec.project)}/branches/${encodeURIComponent(spec.branchId)}`;
          let response: NeonBranchResponse | undefined;
          let alreadyAbsent = false;
          try {
            response = await client.request<NeonBranchResponse | undefined>({
              method: "DELETE",
              path,
              query: { hard_delete: spec.hardDelete }
            });
          } catch (error) {
            if (providerErrorStatus(error) !== 404) {
              throw error;
            }
            alreadyAbsent = true;
          }
          if (response !== undefined) await confirmBranchDeletion(client, spec, path, response);
          const receipt = context.receipts
            ? context.createReceipt({
                type: "database.branch.delete",
                capabilityPath: "database.branchDelete",
                startedAt,
                policy: {
                  decision: "allowed",
                  applied: context.policy,
                  notes: [
                    "Neon branch deletion is native.",
                    spec.hardDelete
                      ? "hard_delete requested; branch recovery window is bypassed if Neon account supports it."
                      : "Default Neon delete behavior may allow branch recovery.",
                    ...(alreadyAbsent ? ["Branch was already absent; delete treated as idempotent success."] : [])
                  ]
                },
                resource: { id: spec.branchId, status: "deleted" },
                metadata: neonReceiptMetadata({ project: spec.project, hardDelete: spec.hardDelete })
              })
            : undefined;
          return { id: spec.branchId, provider, project: spec.project, status: "deleted", receipt };
        },
        reset: async (spec: ResetDatabaseBranchSpec, context: AdapterContext): Promise<ResetDatabaseBranch> => {
          const client = getClient();
          const startedAt = new Date();
          const body = resetBranchBody(spec);
          const response = await client.request<NeonBranchResponse>({
            method: "POST",
            path: `/projects/${encodeURIComponent(spec.project)}/branches/${encodeURIComponent(spec.branchId)}/restore`,
            body
          });
          const progress = branchProgress(response);
          const status: ResetDatabaseBranch["status"] = progress.phase === "ready" ? "ready" : progress.phase === "failed" ? "failed" : "resetting";
          const receipt = context.receipts
            ? context.createReceipt({
                type: "database.branch.reset",
                capabilityPath: "database.branchReset",
                startedAt,
                policy: {
                  decision: "allowed",
                  applied: context.policy,
                  notes: [
                    "Neon branch reset is mapped to the native branch restore API.",
                    spec.pointInTime || spec.sourceLsn ? "Point-in-time restore input was delegated to Neon." : "Reset uses the head of the source branch.",
                    "Connection strings are not fetched by reset; call branch create or provider APIs when connection metadata is needed."
                  ]
                },
                resource: {
                  id: response.branch.id,
                  name: response.branch.name,
                  status
                },
                metadata: neonReceiptMetadata({
                  ...progressMetadata(progress),
                  project: spec.project,
                  sourceBranchId: body.source_branch_id,
                  sourceTimestamp: spec.pointInTime,
                  sourceLsn: spec.sourceLsn,
                  preserveUnderName: spec.preserveUnderName,
                  parent: response.branch.parent_id,
                  reason: spec.reason,
                  labels: spec.labels
                })
              })
            : undefined;
          return {
            id: response.branch.id,
            provider,
            project: spec.project,
            parent: response.branch.parent_id,
            status,
            receipt,
            metadata: {
              ...progressMetadata(progress),
              name: response.branch.name,
              sourceBranchId: body.source_branch_id,
              preserveUnderName: spec.preserveUnderName
            }
          };
        }
      }
    }
  };
}
