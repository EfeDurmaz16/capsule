import type { CaptureBounds, CaptureTruncation } from "./bounds.js";
import type { MachineStatus } from "./lifecycle.js";

export type SupportLevel = "native" | "emulated" | "unsupported" | "experimental";

export type CapsuleDomain = "sandbox" | "job" | "service" | "function" | "edge" | "database" | "machine" | "preview" | "resource";

export type ProviderOptionValue = string | number | boolean | null | ProviderOptionValue[] | { [key: string]: ProviderOptionValue };

export type ProviderOptions = Record<string, ProviderOptionValue>;

export interface CapabilityMap {
  sandbox?: {
    create: SupportLevel;
    exec: SupportLevel;
    fileRead: SupportLevel;
    fileWrite: SupportLevel;
    fileList: SupportLevel;
    upload?: SupportLevel;
    download?: SupportLevel;
    destroy: SupportLevel;
    snapshot?: SupportLevel;
    restore?: SupportLevel;
    exposePort?: SupportLevel;
    mountWorkspace?: SupportLevel;
    networkPolicy?: SupportLevel;
    filesystemPolicy?: SupportLevel;
    secretMounting?: SupportLevel;
    streamingLogs?: SupportLevel;
    artifacts?: SupportLevel;
  };
  job?: {
    run: SupportLevel;
    status: SupportLevel;
    cancel: SupportLevel;
    logs: SupportLevel;
    artifacts: SupportLevel;
    timeout: SupportLevel;
    env: SupportLevel;
    resources?: SupportLevel;
  };
  service?: {
    deploy: SupportLevel;
    update: SupportLevel;
    delete: SupportLevel;
    status: SupportLevel;
    logs: SupportLevel;
    url: SupportLevel;
    scale?: SupportLevel;
    rollback?: SupportLevel;
    domains?: SupportLevel;
    healthcheck?: SupportLevel;
    secrets?: SupportLevel;
  };
  edge?: {
    deploy: SupportLevel;
    status?: SupportLevel;
    version?: SupportLevel;
    release?: SupportLevel;
    rollback: SupportLevel;
    routes: SupportLevel;
    bindings?: SupportLevel;
    logs?: SupportLevel;
    url?: SupportLevel;
  };
  database?: {
    branchCreate: SupportLevel;
    branchDelete: SupportLevel;
    branchReset?: SupportLevel;
    connectionString: SupportLevel;
    migrate?: SupportLevel;
    snapshot?: SupportLevel;
    restore?: SupportLevel;
  };
  preview?: {
    create: SupportLevel;
    destroy: SupportLevel;
    status: SupportLevel;
    logs: SupportLevel;
    urls: SupportLevel;
    ttl?: SupportLevel;
    cleanup?: SupportLevel;
  };
  machine?: {
    create: SupportLevel;
    status?: SupportLevel;
    exec: SupportLevel;
    start: SupportLevel;
    stop: SupportLevel;
    destroy: SupportLevel;
    snapshot?: SupportLevel;
    volume?: SupportLevel;
    network?: SupportLevel;
  };
}

export interface CapsulePolicy {
  network?: {
    mode: "none" | "allowlist" | "all";
    allowedHosts?: string[];
  };
  filesystem?: {
    read?: string[];
    write?: string[];
  };
  secrets?: {
    allowed?: string[];
    redactFromLogs?: boolean;
    redactionProfile?: "standard" | "strict";
    redactKeys?: string[];
  };
  limits?: {
    timeoutMs?: number;
    maxStdoutBytes?: number;
    maxStderrBytes?: number;
    memoryMb?: number;
    cpu?: number;
  };
  cost?: {
    maxUsd?: number;
  };
  ttl?: {
    maxMs?: number;
  };
  approvals?: {
    required?: boolean;
    reason?: string;
  };
}

export type PolicyEnforcement = "native" | "delegated" | "advisory" | "unsupported";

export interface PolicyTraceEntry {
  check: string;
  verdict: "passed" | "noted" | "denied";
}

export interface PolicyCostDecision {
  requestedUsd?: number;
  limitUsd: number;
  withinLimit: boolean;
}

export interface PolicyTtlDecision {
  requestedMs?: number;
  limitMs: number;
  withinLimit: boolean;
}

export interface PolicyNetworkHostDecision {
  host: string;
  allowed: boolean;
}

export interface PolicyNetworkDecision {
  mode: "none" | "allowlist" | "all";
  support: SupportLevel | "unknown";
  hosts: PolicyNetworkHostDecision[];
}

export interface CapsuleReceiptPolicy {
  decision: "allowed" | "denied";
  applied: CapsulePolicy;
  notes?: string[];
  enforcement?: PolicyEnforcement;
  trace?: PolicyTraceEntry[];
  cost?: PolicyCostDecision;
  ttl?: PolicyTtlDecision;
  network?: PolicyNetworkDecision;
}

export interface CapsuleApprovalGrant {
  approved: boolean;
  id?: string;
  approver?: string;
  reason?: string;
  approvedAt?: string;
  expiresAt?: string;
  capabilities?: string[];
  resources?: CapsuleApprovalResourceScope[];
  metadata?: Record<string, string>;
}

/**
 * Request for a fresh cleanup approval (CD-APPROVAL). Cleanup code asks a resolver for a grant scoped to
 * the cleanup action instead of reusing the grant that authorized creation.
 */
export interface CleanupApprovalRequest {
  /** Capability path of the cleanup action, for example "service.delete" or "sandbox.destroy". */
  capabilityPath: string;
  /** Resource the cleanup targets, in approval-scope form. */
  resource: CapsuleApprovalResourceScope;
  reason?: string;
  /**
   * Context that tells apart cleanup actions whose approval scope alone is identical, for example two
   * services named "web" in different namespaces or on different providers. All fields are optional and
   * informational: a resolver uses them to decide whether to grant this one action. The grant it returns
   * is applied to this action only.
   */
  context?: CleanupApprovalContext;
}

export interface CleanupApprovalContext {
  /** Provider of the resource, for example "neon" or "kubernetes". */
  provider?: string;
  /** Adapter name of the Capsule that created the resource and will run the cleanup. */
  adapter?: string;
  /** Graph-local resource reference, unique within one preview. */
  resourceRef?: string;
  /** Cleanup plan action id, unique within one preview run. */
  actionId?: string;
  /** Preview the resource belongs to. */
  previewId?: string;
  /** Provider scope that disambiguates the native id, for example the database project. */
  scope?: Record<string, string>;
}

/**
 * Supplies a fresh grant for one cleanup action. Returning undefined means no approval; the cleanup is
 * then denied under an approval-required policy and reported as residual, never silently authorized.
 */
export type CleanupApprovalResolver = (request: CleanupApprovalRequest) => CapsuleApprovalGrant | undefined | Promise<CapsuleApprovalGrant | undefined>;

export interface CapsuleApprovalResourceScope {
  type?: CapsuleDomain | string;
  id?: string;
  name?: string;
  project?: string;
  provider?: string;
  path?: string;
}

export interface LogEntry {
  timestamp: string;
  stream: "stdout" | "stderr" | "system";
  message: string;
  /** Instance the line came from when multiple emit into one stream (e.g. a Kubernetes pod name or Docker container id). Omitted when attribution is not available. */
  source?: string;
}

export interface Artifact {
  name: string;
  path?: string;
  contentType?: string;
  sizeBytes?: number;
  sha256?: string;
  url?: string;
}

export interface CapsuleReceipt {
  id: string;
  schemaVersion?: string;
  parentId?: string;
  type:
    | "sandbox.create"
    | "sandbox.exec"
    | "sandbox.file.write"
    | "sandbox.file.read"
    | "sandbox.file.list"
    | "sandbox.destroy"
    | "job.run"
    | "job.status"
    | "job.cancel"
    | "job.logs"
    | "service.deploy"
    | "service.status"
    | "service.update"
    | "service.rollback"
    | "service.delete"
    | "service.logs"
    | "edge.deploy"
    | "edge.status"
    | "edge.version"
    | "edge.release"
    | "edge.rollback"
    | "edge.logs"
    | "database.branch.create"
    | "database.branch.delete"
    | "database.branch.reset"
    | "database.migrate"
    | "preview.create"
    | "preview.destroy"
    | "preview.status"
    | "preview.logs"
    | "preview.urls"
    | "preview.cleanup"
    | "machine.create"
    | "machine.status"
    | "machine.start"
    | "machine.stop"
    | "machine.exec"
    | "machine.destroy";
  provider: string;
  adapter: string;
  capabilityPath: string;
  supportLevel: SupportLevel;
  command?: string[];
  image?: string;
  source?: Record<string, unknown>;
  cwd?: string;
  providerOptions?: ProviderOptions;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  exitCode?: number;
  stdoutHash?: string;
  stderrHash?: string;
  artifactHashes?: string[];
  policy: CapsuleReceiptPolicy;
  resource?: {
    id?: string;
    name?: string;
    url?: string;
    status?: string;
  };
  metadata?: CapsuleReceiptMetadata;
  signature?: {
    algorithm: string;
    value: string;
    keyId?: string;
  };
}

export interface CapsuleReceiptMetadata extends Record<string, unknown> {
  providerEvidence?: "provider-http";
  providerRequestId?: string;
  providerApiVersion?: string;
  providerRegion?: string;
  runtimeVersion?: string;
  adapterVersion?: string;
  idempotencyKey?: string;
  idempotencyScope?: string;
  operationTag?: string;
  sourceResourceId?: string;
  parentResourceId?: string;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  logs: LogEntry[];
  artifacts: Artifact[];
  receipt?: CapsuleReceipt;
  /** Present when the adapter applied capture bounds; says per stream whether output was truncated. */
  truncation?: {
    stdout?: CaptureTruncation;
    stderr?: CaptureTruncation;
  };
}

export interface CreateSandboxSpec {
  image?: string;
  name?: string;
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  labels?: Record<string, string>;
  providerOptions?: ProviderOptions;
  exposedPorts?: Array<{
    containerPort: number;
    hostPort?: number;
    protocol?: "tcp" | "udp";
    hostIp?: string;
  }>;
}

/**
 * Identity of an existing sandbox to attach to with `Capsule.sandbox.attach`. Attaching makes no
 * provider call that changes state: it only gives later governed operations (exec, file access,
 * destroy) a handle. The caller owns the decision that this sandbox may be acted on, for example by
 * checking a scoped locator and owner labels first.
 */
export interface AttachSandboxSpec {
  /** Provider-native sandbox id, as returned in `SandboxHandle.id` by `sandbox.create`. */
  id: string;
}

export interface SandboxHandle {
  id: string;
  provider: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export interface ExecSpec {
  command: string[] | string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  idempotencyKey?: string;
  /**
   * Cancels the in-flight command request on adapters that explicitly support it. A signal that
   * already aborted prevents execution. The command may continue after a client-side abort.
   */
  signal?: AbortSignal;
  input?: string;
  // Container paths to collect as artifacts after the command runs. Adapters that support artifact
  // collection copy these out and return them on ExecResult.artifacts; adapters that do not ignore it.
  artifactPaths?: string[];
  /**
   * Fresh approval for this exec only. When present it replaces the grant captured at sandbox.create
   * for this operation and is validated against sandbox.exec and this sandbox. The captured create grant
   * remains a compatibility fallback and is validated the same way. Capsule does not forward it to the
   * adapter.
   */
  approval?: CapsuleApprovalGrant;
  /**
   * Output capture bounds. maxBytes applies to stdout and stderr separately; policy.limits.maxStdoutBytes
   * and maxStderrBytes act as ceilings. Adapters that adopt bounds report truncation on ExecResult.
   */
  bounds?: CaptureBounds;
  providerOptions?: ProviderOptions;
}

/** Options for Sandbox.destroy. */
export interface SandboxDestroyOptions {
  /**
   * Fresh approval for this destroy. When present it replaces the grant captured at sandbox.create and
   * is validated against sandbox.destroy and this sandbox. A create-only grant never authorizes destroy.
   */
  approval?: CapsuleApprovalGrant;
  reason?: string;
}

export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "directory" | "unknown";
  sizeBytes?: number;
}

export interface Sandbox {
  handle: SandboxHandle;
  exec(spec: ExecSpec): Promise<ExecResult>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  listFiles(path: string): Promise<FileEntry[]>;
  destroy(options?: SandboxDestroyOptions): Promise<void>;
}

export interface RunJobSpec {
  name?: string;
  image: string;
  command?: string[] | string;
  env?: Record<string, string>;
  timeoutMs?: number;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  resources?: {
    cpu?: number;
    memoryMb?: number;
  };
  labels?: Record<string, string>;
  providerOptions?: ProviderOptions;
}

export type JobRunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface JobRun {
  id: string;
  provider: string;
  status: JobRunStatus;
  result?: ExecResult;
  receipt?: CapsuleReceipt;
}

export interface JobStatusSpec {
  id: string;
  providerOptions?: ProviderOptions;
}

export interface JobStatusResult {
  id: string;
  provider: string;
  status: JobRunStatus;
  result?: ExecResult;
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface CancelJobSpec {
  id: string;
  reason?: string;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  providerOptions?: ProviderOptions;
}

export interface CancelJobResult {
  id: string;
  provider: string;
  status: "cancelled" | "cancelling";
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface JobLogsSpec {
  id: string;
  since?: string;
  until?: string;
  limit?: number;
  follow?: boolean;
  /** Opaque cursor from a prior result's nextCursor to fetch the next page. Adapters without a paged log API ignore it. */
  cursor?: string;
  /** Client-side capture bounds (bytes, records, deadline, concurrency). See CaptureBounds. */
  bounds?: CaptureBounds;
  providerOptions?: ProviderOptions;
}

export interface JobLogsResult {
  id: string;
  provider: string;
  logs: LogEntry[];
  /** Present when the adapter applied capture bounds; states whether and why logs were cut short. */
  truncation?: CaptureTruncation;
  /** Opaque cursor to pass back as spec.cursor for the next page. Absent when there are no more pages or the provider does not page logs. */
  nextCursor?: string;
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

/** Trusted approval for promoting one immutable service image to one recovery target. */
export interface ServicePromotionGrant {
  readonly id: string;
  readonly image: string;
  readonly provider: string;
  readonly scope: string;
  readonly serviceName: string;
}

export interface DeployServiceSpec {
  name: string;
  image?: string;
  source?: {
    path?: string;
    repo?: string;
    ref?: string;
  };
  ports?: Array<{
    port: number;
    public?: boolean;
    protocol?: "http" | "tcp";
  }>;
  env?: Record<string, string>;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  resources?: {
    cpu?: number;
    memoryMb?: number;
  };
  scale?: {
    min?: number;
    max?: number;
  };
  healthcheck?: {
    path?: string;
    command?: string[] | string;
  };
  labels?: Record<string, string>;
  providerOptions?: ProviderOptions;
}

export interface ServiceDeployment {
  id: string;
  provider: string;
  name: string;
  status: ServiceStatus;
  url?: string;
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export type ServiceStatus = "deploying" | "ready" | "failed" | "deleted";

export interface ServiceStatusSpec {
  id: string;
  providerOptions?: ProviderOptions;
}

export interface ServiceStatusResult {
  id: string;
  provider: string;
  name?: string;
  status: ServiceStatus;
  url?: string;
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface UpdateServiceSpec {
  id: string;
  image?: string;
  source?: {
    path?: string;
    repo?: string;
    ref?: string;
  };
  ports?: Array<{
    port: number;
    public?: boolean;
    protocol?: "http" | "tcp";
  }>;
  env?: Record<string, string>;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  resources?: {
    cpu?: number;
    memoryMb?: number;
  };
  scale?: {
    min?: number;
    max?: number;
  };
  healthcheck?: {
    path?: string;
    command?: string[] | string;
  };
  labels?: Record<string, string>;
  providerOptions?: ProviderOptions;
}

export interface RollbackServiceSpec {
  id: string;
  revision?: string;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  providerOptions?: ProviderOptions;
}

export interface DeleteServiceSpec {
  id: string;
  force?: boolean;
  reason?: string;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  providerOptions?: ProviderOptions;
}

export interface DeletedService {
  id: string;
  provider: string;
  name?: string;
  status: "deleted";
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface ServiceLogsSpec {
  id: string;
  since?: string;
  until?: string;
  limit?: number;
  follow?: boolean;
  /** Opaque cursor from a prior result's nextCursor to fetch the next page. Adapters without a paged log API ignore it. */
  cursor?: string;
  /** Client-side capture bounds (bytes, records, deadline, concurrency). See CaptureBounds. */
  bounds?: CaptureBounds;
  providerOptions?: ProviderOptions;
}

export interface ServiceLogsResult {
  id: string;
  provider: string;
  name?: string;
  logs: LogEntry[];
  /** Present when the adapter applied capture bounds; states whether and why logs were cut short. */
  truncation?: CaptureTruncation;
  /** Opaque cursor to pass back as spec.cursor for the next page. Absent when there are no more pages or the provider does not page logs. */
  nextCursor?: string;
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface DeployEdgeSpec {
  name: string;
  source?: {
    path?: string;
    entrypoint?: string;
    repo?: string;
    ref?: string;
  };
  runtime?: "node" | "workers" | "edge" | "deno" | "bun";
  env?: Record<string, string>;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  routes?: string[];
  bindings?: Record<string, unknown>;
  labels?: Record<string, string>;
  providerOptions?: ProviderOptions;
}

export interface EdgeDeployment {
  id: string;
  provider: string;
  name: string;
  status: "deploying" | "ready" | "failed" | "deleted";
  url?: string;
  receipt?: CapsuleReceipt;
}

export interface EdgeStatusSpec {
  id: string;
  providerOptions?: ProviderOptions;
}

export interface EdgeStatusResult {
  id: string;
  provider: string;
  name?: string;
  status: EdgeDeployment["status"];
  url?: string;
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface VersionEdgeSpec {
  deploymentId?: string;
  name: string;
  source?: DeployEdgeSpec["source"];
  runtime?: DeployEdgeSpec["runtime"];
  env?: Record<string, string>;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  bindings?: Record<string, unknown>;
  labels?: Record<string, string>;
  providerOptions?: ProviderOptions;
}

export interface EdgeVersion {
  id: string;
  provider: string;
  name: string;
  deploymentId?: string;
  status: "created" | "building" | "ready" | "failed";
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface ReleaseEdgeVersionSpec {
  versionId: string;
  deploymentId?: string;
  alias?: string;
  redirect?: string | null;
  routes?: string[];
  traffic?: number;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  labels?: Record<string, string>;
  providerOptions?: ProviderOptions;
}

export interface EdgeRelease {
  id: string;
  provider: string;
  versionId: string;
  deploymentId?: string;
  alias?: string;
  status: "releasing" | "ready" | "failed";
  url?: string;
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface RollbackEdgeSpec {
  deploymentId: string;
  targetVersionId?: string;
  reason?: string;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  providerOptions?: ProviderOptions;
}

export interface EdgeRollback {
  id: string;
  provider: string;
  deploymentId: string;
  targetVersionId?: string;
  status: "rolling_back" | "ready" | "failed";
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface EdgeLogsSpec {
  id: string;
  since?: string;
  until?: string;
  limit?: number;
  follow?: boolean;
  /** Opaque cursor from a prior result's nextCursor to fetch the next page. Adapters without a paged log API ignore it. */
  cursor?: string;
  /** Client-side capture bounds (bytes, records, deadline, concurrency). See CaptureBounds. */
  bounds?: CaptureBounds;
  providerOptions?: ProviderOptions;
}

export interface EdgeLogsResult {
  id: string;
  provider: string;
  name?: string;
  logs: LogEntry[];
  /** Present when the adapter applied capture bounds; states whether and why logs were cut short. */
  truncation?: CaptureTruncation;
  /** Opaque cursor to pass back as spec.cursor for the next page. Absent when there are no more pages or the provider does not page logs. */
  nextCursor?: string;
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface CreateDatabaseBranchSpec {
  project: string;
  parent?: string;
  name: string;
  ttlMs?: number;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  labels?: Record<string, string>;
  providerOptions?: ProviderOptions;
}

export interface DeleteDatabaseBranchSpec {
  project: string;
  branchId: string;
  hardDelete?: boolean;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  providerOptions?: ProviderOptions;
}

export interface ResetDatabaseBranchSpec {
  project: string;
  branchId: string;
  sourceBranchId?: string;
  sourceLsn?: string;
  preserveUnderName?: string;
  parent?: string;
  pointInTime?: string;
  reason?: string;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  labels?: Record<string, string>;
  providerOptions?: ProviderOptions;
}

export interface MigrateDatabaseSpec {
  project: string;
  branchId: string;
  command?: string[] | string;
  migrations?: Array<{
    id?: string;
    name?: string;
    sql?: string;
    path?: string;
  }>;
  dryRun?: boolean;
  env?: Record<string, string>;
  timeoutMs?: number;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  labels?: Record<string, string>;
  providerOptions?: ProviderOptions;
}

export interface DatabaseBranch {
  id: string;
  provider: string;
  project: string;
  name: string;
  parent?: string;
  connectionString?: string;
  status: "creating" | "ready" | "failed" | "deleted";
  receipt?: CapsuleReceipt;
}

export interface DeletedDatabaseBranch {
  id: string;
  provider: string;
  project: string;
  status: "deleted";
  receipt?: CapsuleReceipt;
}

export interface ResetDatabaseBranch {
  id: string;
  provider: string;
  project: string;
  parent?: string;
  status: "resetting" | "ready" | "failed";
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface DatabaseMigration {
  id: string;
  provider: string;
  project: string;
  branchId: string;
  status: "running" | "succeeded" | "failed" | "skipped";
  logs?: LogEntry[];
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface CreatePreviewSpec {
  name: string;
  source?: {
    repo?: string;
    ref?: string;
    path?: string;
  };
  ttlMs?: number;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  services?: DeployServiceSpec[];
  edges?: DeployEdgeSpec[];
  databases?: CreateDatabaseBranchSpec[];
  jobs?: RunJobSpec[];
  labels?: Record<string, string>;
  providerOptions?: ProviderOptions;
}

export interface PreviewUrlEntry {
  resourceId: string;
  type: CapsuleDomain;
  provider: string;
  url: string;
}

export interface PreviewEnvironment {
  id: string;
  provider: string;
  name: string;
  status: "creating" | "ready" | "failed" | "deleted";
  urls: string[];
  urlEntries?: PreviewUrlEntry[];
  resources: Array<{
    type: CapsuleDomain;
    id: string;
    provider: string;
    name?: string;
  }>;
  receipt?: CapsuleReceipt;
}

export interface DestroyPreviewSpec {
  id: string;
  force?: boolean;
  reason?: string;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  providerOptions?: ProviderOptions;
}

export interface PreviewStatusSpec {
  id: string;
  providerOptions?: ProviderOptions;
}

export interface PreviewStatusResult {
  id: string;
  provider: string;
  name?: string;
  status: PreviewEnvironment["status"];
  urls?: string[];
  resources?: PreviewEnvironment["resources"];
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface PreviewLogsSpec {
  id: string;
  since?: string;
  until?: string;
  limit?: number;
  follow?: boolean;
  /** Opaque cursor from a prior result's nextCursor to fetch the next page. Adapters without a paged log API ignore it. */
  cursor?: string;
  /** Client-side capture bounds (bytes, records, deadline, concurrency). See CaptureBounds. */
  bounds?: CaptureBounds;
  providerOptions?: ProviderOptions;
}

export interface PreviewLogsResult {
  id: string;
  provider: string;
  logs: LogEntry[];
  /** Present when the adapter applied capture bounds; states whether and why logs were cut short. */
  truncation?: CaptureTruncation;
  /** Opaque cursor to pass back as spec.cursor for the next page. Absent when there are no more pages or the provider does not page logs. */
  nextCursor?: string;
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface PreviewUrlsSpec {
  id: string;
  providerOptions?: ProviderOptions;
}

export interface PreviewUrlsResult {
  id: string;
  provider: string;
  urls: string[];
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface CleanupPreviewSpec {
  id: string;
  force?: boolean;
  reason?: string;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  providerOptions?: ProviderOptions;
}

export interface PreviewCleanupResult {
  id: string;
  provider: string;
  status: "cleaned" | "partial" | "failed";
  cleanedResources?: PreviewEnvironment["resources"];
  failedResources?: Array<PreviewEnvironment["resources"][number] & { error: string }>;
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface DestroyPreviewResult {
  id: string;
  provider: string;
  status: "deleted" | "deleting";
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface CreateMachineSpec {
  name: string;
  image?: string;
  region?: string;
  size?: string;
  env?: Record<string, string>;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  labels?: Record<string, string>;
  providerOptions?: ProviderOptions;
}

export interface Machine {
  id: string;
  provider: string;
  name: string;
  /**
   * Normalized status. Transitional values (creating, starting, stopping, destroying) are reported as
   * observed instead of being collapsed into a stable or failed state. The native state stays in metadata.
   */
  status: MachineStatus;
  receipt?: CapsuleReceipt;
}

export interface MachineStatusSpec {
  id: string;
  providerOptions?: ProviderOptions;
}

export interface MachineStatusResult {
  id: string;
  provider: string;
  name?: string;
  status: Machine["status"];
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}

export interface StartMachineSpec {
  id: string;
  reason?: string;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  providerOptions?: ProviderOptions;
}

export interface StopMachineSpec {
  id: string;
  force?: boolean;
  reason?: string;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  providerOptions?: ProviderOptions;
}

export interface DestroyMachineSpec {
  id: string;
  force?: boolean;
  reason?: string;
  approval?: CapsuleApprovalGrant;
  idempotencyKey?: string;
  providerOptions?: ProviderOptions;
}

export interface MachineLifecycleResult {
  id: string;
  provider: string;
  status: "running" | "stopped" | "deleted" | "stopping" | "starting" | "destroying";
  receipt?: CapsuleReceipt;
  metadata?: Record<string, unknown>;
}
