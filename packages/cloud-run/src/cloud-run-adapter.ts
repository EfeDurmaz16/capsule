import manifest from "../package.json" with { type: "json" };
import { createHash, randomBytes } from "node:crypto";
import {
  AdapterExecutionError,
  PendingOperationError,
  UnknownOutcomeError,
  providerErrorStatus,
  resourceLocator,
  capsuleOperationTags,
  logsFromOutput,
  providerRuntimeMetadata,
  redactLogEntries,
  type AdapterContext,
  type CapsuleAdapter,
  type CapabilityMap,
  type CancelJobResult,
  type CancelJobSpec,
  type DeletedService,
  type DeleteServiceSpec,
  type DeployServiceSpec,
  type JobStatusResult,
  type JobStatusSpec,
  type JobLogsResult,
  type JobLogsSpec,
  type JobRun,
  type LogEntry,
  type RollbackServiceSpec,
  type ResourceLocator,
  type RunJobSpec,
  type ServiceDeployment,
  type ServiceLogsResult,
  type ServiceLogsSpec,
  type ServiceStatusResult,
  type ServiceStatusSpec,
  type UpdateServiceSpec
} from "@capsule-sdk/core";
import {
  CloudRunClient,
  type CloudRunClientOptions,
  type CloudRunExecution,
  type CloudLoggingEntry,
  type CloudRunOperation,
  type CloudRunService
} from "./cloud-run-client.js";
import { cloudRunEnvName, cloudRunSecretName, cloudRunSecretVersion } from "./service-deploy-config.js";

export interface CloudRunAdapterOptions extends CloudRunClientOptions {
  logRedactionEnv?: Record<string, string>;
}

const provider = "cloud-run";
const adapter = "cloud-run";
const adapterVersion = manifest.version;
const providerApiVersion = "run.googleapis.com/v2";
const loggingApiVersion = "logging.googleapis.com/v2";
const recoveryOwnerLabel = "capsule-owner";

/** A Secret Manager identifier and exact version or version alias. */
export type CloudRunSecretReference = { secret: string; version: string };

/** Provider-specific options for Cloud Run service creation and secret-only updates. */
export type CloudRunServiceProviderOptions = {
  secretEnv?: Record<string, CloudRunSecretReference>;
};

type CloudRunSecretEnvEntry = { name: string; valueSource: { secretKeyRef: CloudRunSecretReference } };

export const cloudRunCapabilities: CapabilityMap = {
  sandbox: {
    create: "unsupported",
    exec: "unsupported",
    fileRead: "unsupported",
    fileWrite: "unsupported",
    fileList: "unsupported",
    destroy: "unsupported"
  },
  job: {
    run: "native",
    status: "native",
    cancel: "native",
    logs: "native",
    artifacts: "unsupported",
    timeout: "native",
    env: "native",
    resources: "experimental"
  },
  service: {
    deploy: "native",
    update: "native",
    delete: "native",
    status: "native",
    logs: "native",
    url: "native",
    scale: "native",
    rollback: "native",
    healthcheck: "experimental",
    secrets: "native"
  },
  edge: {
    deploy: "unsupported",
    rollback: "unsupported",
    routes: "unsupported"
  },
  database: {
    branchCreate: "unsupported",
    branchDelete: "unsupported",
    connectionString: "unsupported"
  },
  preview: {
    create: "unsupported",
    destroy: "unsupported",
    status: "unsupported",
    logs: "unsupported",
    urls: "unsupported"
  },
  machine: {
    create: "unsupported",
    exec: "unsupported",
    start: "unsupported",
    stop: "unsupported",
    destroy: "unsupported"
  }
};

function normalizeCommand(command: string[] | string | undefined): { command?: string[]; args?: string[] } {
  if (!command) return {};
  const parts = typeof command === "string" ? ["sh", "-lc", command] : command;
  const [entrypoint, ...args] = parts;
  return { command: entrypoint ? [entrypoint] : undefined, args };
}

function env(env?: Record<string, string>): Array<{ name: string; value: string }> {
  return Object.entries(env ?? {}).map(([name, value]) => ({ name, value }));
}

export function serviceSecretEnv(spec: DeployServiceSpec | UpdateServiceSpec): CloudRunSecretEnvEntry[] | undefined {
  const entries = spec.providerOptions?.secretEnv;
  if (entries === undefined) return undefined;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    throw new AdapterExecutionError("Cloud Run providerOptions.secretEnv must be a map of environment names to secret references.");
  }
  return Object.entries(entries).map(([name, ref]) => {
    if (!cloudRunEnvName.test(name)) {
      throw new AdapterExecutionError("Cloud Run secret environment variable names must be valid identifiers.");
    }
    if (Object.hasOwn(spec.env ?? {}, name)) {
      throw new AdapterExecutionError("A Cloud Run variable cannot be set in both env and providerOptions.secretEnv.");
    }
    if (
      !ref ||
      typeof ref !== "object" ||
      Array.isArray(ref) ||
      Object.keys(ref).length !== 2 ||
      !Object.hasOwn(ref, "secret") ||
      !Object.hasOwn(ref, "version") ||
      typeof ref.secret !== "string" ||
      !cloudRunSecretName.test(ref.secret) ||
      typeof ref.version !== "string" ||
      !cloudRunSecretVersion.test(ref.version)
    ) {
      throw new AdapterExecutionError("A Cloud Run secret reference needs a Secret Manager name and an explicit version number or alias.");
    }
    return { name, valueSource: { secretKeyRef: { secret: ref.secret, version: ref.version } } };
  });
}

function serviceEnvForPolicy(envVars: Record<string, string> | undefined, references: Array<{ name: string }> | undefined) {
  if (!references?.length) return envVars;
  // Apply the same environment-name allowlist without fetching or inspecting any secret value.
  return { ...envVars, ...Object.fromEntries(references.map(({ name }) => [name, ""])) };
}

function resources(resources?: { cpu?: number; memoryMb?: number }): Record<string, string> | undefined {
  const limits: Record<string, string> = {};
  if (resources?.cpu !== undefined) limits.cpu = String(resources.cpu);
  if (resources?.memoryMb !== undefined) limits.memory = `${resources.memoryMb}Mi`;
  return Object.keys(limits).length > 0 ? limits : undefined;
}

function timeout(timeoutMs?: number): string | undefined {
  return timeoutMs === undefined ? undefined : `${Math.ceil(timeoutMs / 1000)}s`;
}

function labelsWithOperationTag(
  labels: Record<string, string> | undefined,
  idempotencyKey: string | undefined,
  capabilityPath: string
): Record<string, string> | undefined {
  const merged = { ...(labels ?? {}), ...(capsuleOperationTags({ idempotencyKey, capabilityPath }) ?? {}) };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function container(
  image: string,
  command: string[] | string | undefined,
  envVars: Array<{ name: string; value: string } | CloudRunSecretEnvEntry>,
  limits?: Record<string, string>
) {
  return {
    image,
    ...normalizeCommand(command),
    env: envVars,
    ...(limits ? { resources: { limits } } : {})
  };
}

function jobBody(spec: RunJobSpec) {
  return {
    labels: labelsWithOperationTag(spec.labels, spec.idempotencyKey, "job.run"),
    template: {
      template: {
        timeout: timeout(spec.timeoutMs),
        containers: [container(spec.image, spec.command, env(spec.env), resources(spec.resources))]
      }
    }
  };
}

// Cloud Run probes are HTTP, TCP or gRPC; there is no exec probe. A command healthcheck must never be
// written into Container.command, which is the image ENTRYPOINT and would replace the real server.
function rejectCommandHealthcheck(spec: { healthcheck?: { command?: string[] | string } }, operation: string): void {
  if (spec.healthcheck?.command !== undefined) {
    throw new AdapterExecutionError(
      `Cloud Run ${operation} supports only healthcheck.path (HTTP startup probe); healthcheck.command is not supported because Cloud Run has no exec probe.`
    );
  }
}

// Cloud Run requires a service-name prefix and a maximum total revision length of 63.
function ownedRevision(name: string, owner: string): string {
  const suffix = createHash("sha256")
    .update(owner)
    .digest("hex")
    .slice(0, 62 - name.length);
  return `${name}-${suffix}`;
}

export function serviceBody(spec: DeployServiceSpec, references: CloudRunSecretEnvEntry[] | undefined, deploymentOwner?: string) {
  if (!spec.image) {
    throw new AdapterExecutionError("Cloud Run service.deploy requires spec.image. Source deploy is not implemented.");
  }
  rejectCommandHealthcheck(spec, "service.deploy");
  return {
    labels: labelsWithOperationTag(spec.labels, spec.idempotencyKey, "service.deploy"),
    template: {
      ...(deploymentOwner ? { revision: ownedRevision(spec.name, deploymentOwner) } : {}),
      scaling: {
        minInstanceCount: spec.scale?.min,
        maxInstanceCount: spec.scale?.max
      },
      containers: [
        {
          ...container(spec.image, undefined, [...env(spec.env), ...(references ?? [])], resources(spec.resources)),
          ports: spec.ports?.[0] ? [{ containerPort: spec.ports[0].port, name: spec.ports[0].protocol === "tcp" ? "tcp1" : "http1" }] : undefined,
          startupProbe: spec.healthcheck?.path ? { httpGet: { path: spec.healthcheck.path } } : undefined
        }
      ]
    }
  };
}

function serviceUpdateBody(name: string, spec: UpdateServiceSpec): { body: Record<string, unknown>; updateMask: string[] } {
  if (spec.source) {
    throw new AdapterExecutionError("Cloud Run service.update from source is not implemented. Provide an image for revision updates.");
  }
  rejectCommandHealthcheck(spec, "service.update");
  const limits = resources(spec.resources);
  const hasContainerUpdate = Boolean(spec.image ?? spec.env ?? spec.resources ?? spec.ports ?? spec.healthcheck);
  if (hasContainerUpdate && !spec.image) {
    throw new AdapterExecutionError(
      "Cloud Run service.update requires image when updating container fields so Capsule does not overwrite the existing container with a partial template."
    );
  }
  const body: Record<string, unknown> = { name };
  const updateMask: string[] = [];

  const labels = labelsWithOperationTag(spec.labels, hasContainerUpdate || spec.scale || spec.labels ? spec.idempotencyKey : undefined, "service.update");
  if (labels) {
    body.labels = labels;
    updateMask.push("labels");
  }

  if (hasContainerUpdate || spec.scale) {
    body.template = {
      ...(spec.scale ? { scaling: { minInstanceCount: spec.scale.min, maxInstanceCount: spec.scale.max } } : {}),
      ...(hasContainerUpdate
        ? {
            containers: [
              {
                ...(spec.image ? { image: spec.image } : {}),
                ...(spec.env ? { env: env(spec.env) } : {}),
                ...(limits ? { resources: { limits } } : {}),
                ...(spec.ports?.[0] ? { ports: [{ containerPort: spec.ports[0].port, name: spec.ports[0].protocol === "tcp" ? "tcp1" : "http1" }] } : {}),
                ...(spec.healthcheck?.path ? { startupProbe: { httpGet: { path: spec.healthcheck.path } } } : {})
              }
            ]
          }
        : {})
    };
    updateMask.push(...(spec.scale ? ["template.scaling"] : []), ...(hasContainerUpdate ? ["template.containers"] : []));
  }

  if (updateMask.length === 0) {
    throw new AdapterExecutionError(
      "Cloud Run service.update requires at least one supported change: labels, image, env, resources, ports, healthcheck, or scale."
    );
  }

  return { body, updateMask };
}

const cloudRunContainerFields = new Set([
  "name",
  "image",
  "command",
  "args",
  "env",
  "resources",
  "ports",
  "volumeMounts",
  "workingDir",
  "livenessProbe",
  "startupProbe",
  "readinessProbe",
  "dependsOn",
  "sandboxLauncher",
  "buildInfo"
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function validateSecretUpdate(spec: UpdateServiceSpec, references: CloudRunSecretEnvEntry[]): void {
  if (references.length === 0) throw new AdapterExecutionError("Cloud Run service.update requires at least one secret environment reference.");
  if (
    spec.image !== undefined ||
    spec.source !== undefined ||
    spec.ports !== undefined ||
    spec.env !== undefined ||
    spec.resources !== undefined ||
    spec.scale !== undefined ||
    spec.healthcheck !== undefined ||
    spec.labels !== undefined ||
    Object.keys(spec.providerOptions ?? {}).some((key) => key !== "secretEnv")
  ) {
    throw new AdapterExecutionError("Cloud Run secret environment updates must be sent separately from other service changes or provider options.");
  }
}

function observedSecretRef(source: unknown): CloudRunSecretReference | undefined {
  if (!isRecord(source) || Object.keys(source).length !== 1 || !isRecord(source.secretKeyRef)) return undefined;
  const { secret, version } = source.secretKeyRef;
  if (Object.keys(source.secretKeyRef).length !== 2 || typeof secret !== "string" || !secret || typeof version !== "string" || !version) return undefined;
  return { secret, version };
}

function secretUpdateBody(name: string, service: CloudRunService, references: CloudRunSecretEnvEntry[]) {
  if (!isService(service) || typeof service.etag !== "string" || !service.etag.trim() || service.deleteTime) {
    throw new AdapterExecutionError("Cloud Run secret environment updates require a current Service etag.");
  }
  const containers = service.template?.containers;
  if (!Array.isArray(containers) || containers.length !== 1 || !isRecord(containers[0])) {
    throw new AdapterExecutionError("Cloud Run secret environment updates require exactly one existing container.");
  }
  const container = containers[0];
  if (typeof container.image !== "string" || !/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(container.image)) {
    throw new AdapterExecutionError("Cloud Run secret environment updates require the existing image to be pinned by SHA-256 digest.");
  }
  if (Object.keys(container).some((field) => !cloudRunContainerFields.has(field))) {
    throw new AdapterExecutionError("Cloud Run returned container fields that Capsule cannot safely round-trip for a secret environment update.");
  }
  if (container.resources !== undefined && (!isRecord(container.resources) || typeof container.resources.cpuIdle !== "boolean")) {
    throw new AdapterExecutionError("Cloud Run secret environment updates require an explicit cpuIdle value when the existing container defines resources.");
  }
  const existingEnv = container.env === undefined ? [] : container.env;
  if (!Array.isArray(existingEnv)) throw new AdapterExecutionError("Cloud Run returned an unreadable container environment.");

  const outstanding = new Map(references.map((reference) => [reference.name, reference]));
  const seen = new Set<string>();
  let changed = false;
  const merged = existingEnv.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.name !== "string" || !entry.name || seen.has(entry.name)) {
      throw new AdapterExecutionError("Cloud Run returned missing or duplicate environment names.");
    }
    const replacement = outstanding.get(entry.name);
    const currentRef = observedSecretRef(entry.valueSource);
    const fields = Object.keys(entry);
    const valid = currentRef
      ? fields.length === 2 && !Object.hasOwn(entry, "value")
      : fields.length === 1 || (fields.length === 2 && typeof entry.value === "string");
    if (!valid) throw new AdapterExecutionError("Cloud Run returned an environment entry that Capsule cannot safely round-trip.");
    seen.add(entry.name);
    if (!replacement) return { ...entry, name: entry.name };
    if (!currentRef) throw new AdapterExecutionError("Cloud Run secret environment updates cannot replace an inline environment value.");
    outstanding.delete(entry.name);
    if (replacement.valueSource.secretKeyRef.secret !== currentRef.secret || replacement.valueSource.secretKeyRef.version !== currentRef.version) {
      changed = true;
    }
    return replacement;
  });
  if (!changed && outstanding.size === 0) return undefined;
  if (service.reconciling)
    throw new AdapterExecutionError("Cloud Run is reconciling this service. Wait for the current update before changing secret references.");
  merged.push(...outstanding.values());
  const { buildInfo, ...writableContainer } = container;
  // Field masks cannot address an element of a repeated field. Replay the observed container with its environment merged by name.
  return { body: { name, etag: service.etag, template: { containers: [{ ...writableContainer, env: merged }] } }, env: merged };
}

function isExecution(value: unknown): value is CloudRunExecution {
  return Boolean(value && typeof value === "object" && "name" in value && typeof value.name === "string");
}

function executionStatus(execution: CloudRunExecution): JobRun["status"] {
  switch (execution.completionStatus) {
    case "EXECUTION_SUCCEEDED":
      return "succeeded";
    case "EXECUTION_FAILED":
      return "failed";
    case "EXECUTION_CANCELLED":
      return "cancelled";
    case "EXECUTION_PENDING":
      return "queued";
    case "EXECUTION_RUNNING":
      return "running";
    case "COMPLETION_STATUS_UNSPECIFIED":
    case undefined:
      break;
  }
  if (execution.reconciling || (execution.runningCount ?? 0) > 0) return "running";
  if ((execution.cancelledCount ?? 0) > 0) return "cancelled";
  if ((execution.failedCount ?? 0) > 0) return "failed";
  if (execution.taskCount !== undefined && execution.succeededCount !== undefined && execution.succeededCount >= execution.taskCount) return "succeeded";
  return "queued";
}

function operationStatus(operation: CloudRunOperation): JobRun["status"] {
  if (operation.error) return "failed";
  if (isExecution(operation.response)) return executionStatus(operation.response);
  if (operation.done) return "succeeded";
  const execution = operationExecution(operation);
  return execution ? executionStatus(execution) : "running";
}

// The Execution an operation reports, from its response when done or from its metadata, which Cloud
// Run populates with the Execution for run and cancel operations. Only a real executions/ name counts.
function operationExecution(operation: CloudRunOperation): CloudRunExecution | undefined {
  for (const candidate of [operation.response, operation.metadata]) {
    if (isExecution(candidate) && candidate.name.includes("/executions/")) return candidate;
  }
  return undefined;
}

function isService(value: unknown): value is CloudRunService {
  return Boolean(value && typeof value === "object" && "name" in value && typeof value.name === "string");
}

function serviceUrl(service: Partial<CloudRunService>, operation: CloudRunOperation): string | undefined {
  const uri = service.uri;
  if (typeof uri === "string") return uri;
  const response = operation.response;
  if (response && typeof response === "object" && "uri" in response && typeof response.uri === "string") return response.uri;
  return undefined;
}

function serviceStatus(service: CloudRunService): ServiceDeployment["status"] {
  if (service.deleteTime) return "deleted";
  if (service.reconciling) return "deploying";
  if (service.terminalCondition?.state === "CONDITION_FAILED") return "failed";
  if (service.terminalCondition?.state === "CONDITION_SUCCEEDED") return "ready";
  const readyCondition = service.conditions?.find((condition) => condition.type === "Ready");
  if (readyCondition?.state === "CONDITION_FAILED") return "failed";
  if (readyCondition?.state === "CONDITION_SUCCEEDED") return "ready";
  if (service.latestReadyRevision && service.latestReadyRevision === service.latestCreatedRevision) return "ready";
  return "deploying";
}

// Admin v2 uses revision IDs and fully qualified revision resource names. Normalize only inside the observed service.
function revisionId(client: CloudRunClient, serviceId: string, reference?: string): string | undefined {
  if (!reference) return undefined;
  const [serviceName, revision] = reference.split("/revisions/");
  if (revision === undefined) return /^[a-z0-9-]+$/.test(reference) ? reference : undefined;
  if (
    reference !== `${serviceName}/revisions/${revision}` ||
    !/^[a-z0-9-]+$/.test(revision) ||
    !serviceName.startsWith("projects/") ||
    !client.scopedName("services", serviceName).endsWith(`/services/${serviceId}`)
  ) {
    throw new AdapterExecutionError("Cloud Run revision is outside the deployment's service.");
  }
  return revision;
}

function serviceOperationStatus(operation: CloudRunOperation): ServiceDeployment["status"] {
  if (operation.error) return "failed";
  if (isService(operation.response)) {
    const status = serviceStatus(operation.response);
    if (operation.done && status === "deploying" && !operation.response.reconciling && !operation.response.terminalCondition) {
      return "ready";
    }
    return status;
  }
  if (operation.done) return "ready";
  return "deploying";
}

function locate(client: CloudRunClient, kind: "job" | "service" | "execution", nativeId: string): ResourceLocator {
  return resourceLocator({ provider, kind, nativeId, scope: { project: client.projectId, location: client.location } });
}

function serviceName(client: CloudRunClient, id: string): string {
  return client.scopedName("services", id);
}

function providerBoolean(options: UpdateServiceSpec["providerOptions"], key: string, fallback: boolean): boolean {
  const value = options?.[key];
  return typeof value === "boolean" ? value : fallback;
}

function providerNumber(options: RollbackServiceSpec["providerOptions"], key: string): number | undefined {
  const value = options?.[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  throw new AdapterExecutionError(`Cloud Run service.rollback providerOptions.${key} must be a number.`);
}

function rejectUnsupportedRollbackTraffic(options: RollbackServiceSpec["providerOptions"]): void {
  const traffic = providerNumber(options, "traffic");
  if (traffic === undefined || traffic === 100) return;
  throw new AdapterExecutionError(
    "Cloud Run service.rollback only supports full 100% traffic moves today; partial traffic splits must be modeled explicitly before execution."
  );
}

async function previousRevision(client: CloudRunClient, name: string, service: CloudRunService): Promise<string> {
  const revisions = (await client.listRevisions(name)).revisions ?? [];
  const [revision] = revisions
    .filter((candidate) => !candidate.deleteTime && candidate.name !== service.latestCreatedRevision && candidate.name !== service.latestReadyRevision)
    .sort((a, b) => (b.createTime ?? "").localeCompare(a.createTime ?? ""));
  if (!revision?.name) {
    throw new AdapterExecutionError("Cloud Run rollback requires spec.revision because no previous revision could be selected from the service revision list.");
  }
  return revision.name;
}

function resourceLeaf(id: string, collection: "jobs" | "services" | "executions"): string {
  const marker = `/${collection}/`;
  const index = id.indexOf(marker);
  if (index === -1) return id;
  return id.slice(index + marker.length).split("/")[0] ?? id;
}

function loggingValue(value: string): string {
  return JSON.stringify(value);
}

// Cloud Run can echo inline environment values in templates and free-form diagnostics.
function publicServiceMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicServiceMetadata);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "message" && key !== "details")
      .map(([key, child]) => {
        if (key === "error") {
          const code = child && typeof child === "object" && "code" in child ? child.code : undefined;
          return [key, typeof code === "number" ? { code } : {}];
        }
        if (key !== "env" || !Array.isArray(child)) return [key, publicServiceMetadata(child)];
        return [
          key,
          child.map((entry: unknown) => {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
            return publicServiceMetadata(Object.fromEntries(Object.entries(entry).filter(([field]) => field !== "value")));
          })
        ];
      })
  );
}

function cloudRunReceiptMetadata(client: CloudRunClient, metadata: Record<string, unknown> = {}, apiVersion = providerApiVersion): Record<string, unknown> {
  return {
    ...providerRuntimeMetadata({
      providerApiVersion: apiVersion,
      providerRegion: client.location,
      adapterVersion
    }),
    ...metadata
  };
}

function loggingTimeRange(spec: { since?: string; until?: string }): string[] {
  return [...(spec.since ? [`timestamp>=${loggingValue(spec.since)}`] : []), ...(spec.until ? [`timestamp<=${loggingValue(spec.until)}`] : [])];
}

function jobLogFilter(client: CloudRunClient, spec: JobLogsSpec): string {
  // Validates the id against the configured scope; the filter below always names that scope.
  client.scopedName(spec.id.includes("/executions/") ? "executions" : "jobs", spec.id);
  const jobName = resourceLeaf(spec.id, "jobs");
  const executionName = spec.id.includes("/executions/") ? resourceLeaf(spec.id, "executions") : undefined;
  return [
    'resource.type="cloud_run_job"',
    `resource.labels.project_id=${loggingValue(client.projectId)}`,
    `resource.labels.location=${loggingValue(client.location)}`,
    `resource.labels.job_name=${loggingValue(jobName)}`,
    ...(executionName ? [`labels.execution_name=${loggingValue(executionName)}`] : []),
    ...loggingTimeRange(spec)
  ].join(" AND ");
}

function serviceLogFilter(client: CloudRunClient, spec: ServiceLogsSpec): string {
  client.scopedName("services", spec.id);
  const name = resourceLeaf(spec.id, "services");
  return [
    'resource.type="cloud_run_revision"',
    `resource.labels.project_id=${loggingValue(client.projectId)}`,
    `resource.labels.location=${loggingValue(client.location)}`,
    `resource.labels.service_name=${loggingValue(name)}`,
    ...loggingTimeRange(spec)
  ].join(" AND ");
}

function logEntryMessage(entry: CloudLoggingEntry): string {
  if (typeof entry.textPayload === "string") return entry.textPayload;
  if (entry.jsonPayload !== undefined) return typeof entry.jsonPayload === "string" ? entry.jsonPayload : JSON.stringify(entry.jsonPayload);
  if (entry.protoPayload !== undefined) return typeof entry.protoPayload === "string" ? entry.protoPayload : JSON.stringify(entry.protoPayload);
  return "";
}

function logEntryStream(entry: CloudLoggingEntry): LogEntry["stream"] {
  const logName = entry.logName ?? "";
  if (logName.endsWith("/logs/run.googleapis.com%2Fstdout") || logName.endsWith("/logs/stdout")) return "stdout";
  if (logName.endsWith("/logs/run.googleapis.com%2Fstderr") || logName.endsWith("/logs/stderr")) return "stderr";
  return "system";
}

function normalizeLogEntries(entries: CloudLoggingEntry[] | undefined): LogEntry[] {
  return (entries ?? []).map((entry) => ({
    timestamp: entry.timestamp ?? entry.receiveTimestamp ?? new Date(0).toISOString(),
    stream: logEntryStream(entry),
    message: logEntryMessage(entry)
  }));
}

async function fetchLogs(
  client: CloudRunClient,
  spec: JobLogsSpec | ServiceLogsSpec,
  context: AdapterContext,
  filter: string,
  redactionEnv: Record<string, string> | undefined
): Promise<{ logs: LogEntry[]; nextCursor?: string }> {
  if (spec.follow) {
    throw new AdapterExecutionError("Cloud Run logs follow is not supported by Cloud Logging entries:list. Call logs again to fetch newer entries.");
  }
  const response = await client.listLogEntries({
    resourceNames: [`projects/${client.projectId}`],
    filter,
    orderBy: "timestamp desc",
    pageSize: spec.limit,
    pageToken: spec.cursor
  });
  return {
    logs: redactLogEntries(normalizeLogEntries(response.entries), redactionEnv, context.policy),
    nextCursor: response.nextPageToken || undefined
  };
}

export function cloudRun(options: CloudRunAdapterOptions = {}): CapsuleAdapter {
  // One client per adapter, built on first use, so the Google auth client and its token cache are
  // reused across operations. A constructor failure (missing projectId or location) is not cached.
  let client: CloudRunClient | undefined;
  const getClient = (): CloudRunClient => (client ??= new CloudRunClient(options));
  return {
    name: adapter,
    provider,
    capabilities: cloudRunCapabilities,
    raw: { baseUrl: options.baseUrl ?? "https://run.googleapis.com/v2", projectId: options.projectId, location: options.location },
    job: {
      run: async (spec: RunJobSpec, context: AdapterContext): Promise<JobRun> => {
        const startedAt = new Date();
        const policy = context.evaluatePolicy({ env: spec.env, timeoutMs: spec.timeoutMs });
        const client = getClient();
        const id = spec.name ?? `capsule-job-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
        const jobName = client.resource("jobs", id);
        const jobLocator = locate(client, "job", jobName);
        // jobs.create returns an Operation. :run needs the Job to exist, so creation is always observed
        // to completion (bounded by operationDeadlineMs) and a failed create never proceeds to :run.
        const create = await client.createJob(id, jobBody(spec));
        const created = await client.awaitOperation(create, { operation: "job.run", resource: jobLocator, always: true });
        if (created.error) {
          throw new AdapterExecutionError(`Cloud Run job creation failed: ${created.error.message ?? "unknown error"}`, { operation: created });
        }
        const run = await client.runJob(jobName);
        const operation = await client.waitOperation(run);
        // The Execution comes from the run operation's response or metadata. Without it there is no
        // execution identity to return; the Job name is never substituted for it.
        const execution = operationExecution(operation);
        if (!execution) {
          if (operation.error) {
            throw new AdapterExecutionError(`Cloud Run job execution failed to start: ${operation.error.message ?? "unknown error"}`, { operation });
          }
          const runLocator = resourceLocator({ ...jobLocator, scope: { ...jobLocator.scope }, nativeOperationId: run.name });
          if (operation.done) {
            throw new UnknownOutcomeError("Cloud Run job.run operation finished without reporting its Execution.", {
              operation: "job.run",
              resource: runLocator
            });
          }
          throw new PendingOperationError(
            `Cloud Run job.run for ${jobName} was accepted but has not reported its Execution yet; observe operation ${run.name}.`,
            { operation: "job.run", resource: runLocator, state: "running" }
          );
        }
        const status = operationStatus(operation);
        const runId = execution.name;
        const receipt = context.receipts
          ? context.createReceipt({
              type: "job.run",
              capabilityPath: "job.run",
              startedAt,
              image: spec.image,
              command: typeof spec.command === "string" ? ["sh", "-lc", spec.command] : spec.command,
              exitCode: status === "succeeded" ? 0 : undefined,
              policy: {
                ...policy,
                notes: [
                  ...policy.notes,
                  "Cloud Run job execution is native.",
                  "Cloud Run Admin API does not return stdout/stderr; use Cloud Logging integration for logs."
                ]
              },
              resource: { id: runId, name: runId, status },
              metadata: cloudRunReceiptMetadata(client, { jobName, createOperation: create.name, runOperation: run.name, operation })
            })
          : undefined;
        return {
          id: runId,
          provider,
          status,
          result: status === "succeeded" ? { exitCode: 0, stdout: "", stderr: "", logs: logsFromOutput("", ""), artifacts: [], receipt } : undefined,
          receipt
        };
      },
      status: async (spec: JobStatusSpec): Promise<JobStatusResult> => {
        const client = getClient();
        const execution = await client.getExecution(client.scopedName("executions", spec.id));
        return {
          id: execution.name,
          provider,
          status: executionStatus(execution),
          metadata: { execution }
        };
      },
      cancel: async (spec: CancelJobSpec): Promise<CancelJobResult> => {
        const client = getClient();
        // executions.cancel returns a long-running Operation. Its name identifies the cancel
        // operation, never the Execution, so the result keeps the Execution identity it was given.
        const operation = await client.cancelExecution(client.scopedName("executions", spec.id));
        if (operation.error) {
          throw new AdapterExecutionError(`Cloud Run execution cancellation failed: ${operation.error.message ?? "unknown error"}`, { operation });
        }
        const execution = operationExecution(operation);
        const status = operation.done && execution && executionStatus(execution) === "cancelled" ? "cancelled" : "cancelling";
        return {
          id: spec.id,
          provider,
          status,
          metadata: { operation: operation.name, operationResource: operation, execution, reason: spec.reason }
        };
      },
      logs: async (spec: JobLogsSpec, context: AdapterContext): Promise<JobLogsResult> => {
        const startedAt = new Date();
        const client = getClient();
        const filter = jobLogFilter(client, spec);
        const { logs, nextCursor } = await fetchLogs(client, spec, context, filter, options.logRedactionEnv);
        const receipt = context.receipts
          ? context.createReceipt({
              type: "job.logs",
              capabilityPath: "job.logs",
              startedAt,
              policy: {
                decision: "allowed",
                applied: context.policy,
                notes: ["Cloud Run job logs are read through Cloud Logging entries:list."]
              },
              resource: { id: spec.id, name: resourceLeaf(spec.id, "jobs") },
              metadata: cloudRunReceiptMetadata(
                client,
                { filter, resourceNames: [`projects/${client.projectId}`], orderBy: "timestamp desc", pageSize: spec.limit },
                loggingApiVersion
              )
            })
          : undefined;
        return { id: spec.id, provider, logs, nextCursor, receipt, metadata: { filter } };
      }
    },
    service: {
      recovery: {
        scope: JSON.stringify([options.baseUrl ?? "https://run.googleapis.com/v2", options.projectId, options.projectNumber, options.location]),
        ownerLabel: recoveryOwnerLabel,
        async validate(spec, context) {
          const references = serviceSecretEnv(spec);
          context.evaluatePolicy({ env: serviceEnvForPolicy(spec.env, references) });
          getClient().resource("services", spec.name);
          if (!/^[a-z](?:[a-z0-9-]{0,47}[a-z0-9])?$/.test(spec.name)) throw new AdapterExecutionError("Expected a valid Cloud Run service name.");
          if (!spec.image || !/^.+@sha256:[0-9a-f]{64}$/.test(spec.image))
            throw new AdapterExecutionError("Cloud Run deploy recovery requires a pinned image digest.");
          rejectCommandHealthcheck(spec, "service.deploy");
        },
        async observe(spec, owner) {
          const client = getClient();
          const name = client.resource("services", spec.name);
          let service: CloudRunService;
          try {
            service = await client.getService(name);
          } catch (error) {
            if (providerErrorStatus(error) === 404) return null;
            throw error;
          }
          // Google may return the numeric project number instead of the configured project ID.
          if (
            !service.name?.startsWith("projects/") ||
            !client.scopedName("services", service.name).endsWith(`/services/${spec.name}`) ||
            service.labels?.[recoveryOwnerLabel] !== owner
          ) {
            throw new AdapterExecutionError("Cloud Run service identity or owner differs from the deployment.");
          }
          const containers = service.template?.containers;
          if (!Array.isArray(containers) || containers.length !== 1 || containers[0]?.image !== spec.image) {
            throw new AdapterExecutionError("Cloud Run service image differs from the deployment.");
          }
          const status = serviceStatus(service);
          if (status === "failed" || status === "deleted") throw new AdapterExecutionError(`Cloud Run service is ${status}.`);
          const expectedRevision = ownedRevision(spec.name, owner);
          const revision = revisionId(client, spec.name, service.latestReadyRevision);
          const ready =
            status === "ready" &&
            revision &&
            revision === revisionId(client, spec.name, service.latestCreatedRevision) &&
            service.trafficStatuses?.some((traffic) => traffic.percent === 100 && revisionId(client, spec.name, traffic.revision) === revision);
          if (ready && revision !== expectedRevision) throw new AdapterExecutionError("Cloud Run is serving a different revision than this deployment.");
          return {
            id: service.name,
            provider,
            name: spec.name,
            status: ready ? "ready" : "deploying",
            url: service.uri,
            metadata: { revision: service.latestReadyRevision }
          };
        }
      },
      deploy: async (spec: DeployServiceSpec, context: AdapterContext): Promise<ServiceDeployment> => {
        const startedAt = new Date();
        const references = serviceSecretEnv(spec);
        const policy = context.evaluatePolicy({ env: serviceEnvForPolicy(spec.env, references) });
        const client = getClient();
        const serviceName = client.resource("services", spec.name);
        const create = await client.createService(spec.name, serviceBody(spec, references, context.deploymentOwner));
        const operation = await client.waitOperation(create, "service");
        const status = serviceOperationStatus(operation);
        const service = status === "ready" ? await client.getService(serviceName) : isService(operation.response) ? operation.response : {};
        const url = serviceUrl(service, operation);
        const receipt = context.receipts
          ? context.createReceipt({
              type: "service.deploy",
              capabilityPath: "service.deploy",
              startedAt,
              image: spec.image,
              source: spec.source,
              policy: {
                ...policy,
                notes: [...policy.notes, "Cloud Run service deployment is native.", "This adapter does not change IAM policies or make services public."]
              },
              resource: { id: spec.name, name: serviceName, status, url },
              metadata: cloudRunReceiptMetadata(client, { operation: operation.name, labels: spec.labels })
            })
          : undefined;
        return {
          id: spec.name,
          provider,
          name: spec.name,
          status,
          url,
          receipt,
          metadata: { operation: publicServiceMetadata(operation), service: publicServiceMetadata(service) }
        };
      },
      status: async (spec: ServiceStatusSpec, context: AdapterContext): Promise<ServiceStatusResult> => {
        const startedAt = new Date();
        const client = getClient();
        const name = serviceName(client, spec.id);
        const service = await client.getService(name);
        const status = serviceStatus(service);
        const url = service.uri;
        const receipt = context.receipts
          ? context.createReceipt({
              type: "service.status",
              capabilityPath: "service.status",
              startedAt,
              policy: {
                decision: "allowed",
                applied: context.policy,
                notes: ["Cloud Run service status is read from the Admin API service resource."]
              },
              resource: { id: spec.id, name: service.name, status, url },
              metadata: cloudRunReceiptMetadata(client, { service: publicServiceMetadata(service) })
            })
          : undefined;
        return { id: spec.id, provider, name: service.name, status, url, receipt, metadata: { service: publicServiceMetadata(service) } };
      },
      update: async (spec: UpdateServiceSpec, context: AdapterContext): Promise<ServiceDeployment> => {
        const startedAt = new Date();
        const references = serviceSecretEnv(spec);
        if (references) validateSecretUpdate(spec, references);
        let policy = context.evaluatePolicy({ env: serviceEnvForPolicy(spec.env, references) });
        const client = getClient();
        const name = serviceName(client, spec.id);
        let observed: CloudRunService = { name };
        let request: ReturnType<typeof serviceUpdateBody> | undefined;
        if (references) {
          observed = await client.getService(name);
          const change = secretUpdateBody(name, observed, references);
          if (change) {
            policy = context.evaluatePolicy({ env: serviceEnvForPolicy(undefined, change.env) });
            request = { body: change.body, updateMask: ["template.containers"] };
          }
        } else {
          request = serviceUpdateBody(name, spec);
        }
        let operation: CloudRunOperation | undefined;
        if (request) {
          const patch = await client.updateService(name, request.body, request.updateMask, {
            forceNewRevision: references ? false : providerBoolean(spec.providerOptions, "forceNewRevision", true)
          });
          operation = await client.waitOperation(patch, "service");
        }
        const status = operation ? serviceOperationStatus(operation) : serviceStatus(observed);
        const service = operation
          ? status === "ready"
            ? await client.getService(name)
            : isService(operation.response)
              ? operation.response
              : { name }
          : observed;
        const url = operation ? serviceUrl(service, operation) : service.uri;
        const updateMask = request?.updateMask ?? [];
        const revision = service.latestReadyRevision ?? service.latestCreatedRevision;
        const receipt = context.receipts
          ? context.createReceipt({
              type: "service.update",
              capabilityPath: "service.update",
              startedAt,
              image: spec.image,
              source: spec.source,
              policy: {
                ...policy,
                notes: [
                  ...policy.notes,
                  ...(references
                    ? [
                        request
                          ? "Cloud Run updated secret environment references with a Service etag."
                          : "Cloud Run secret environment references already matched."
                      ]
                    : [
                        "Cloud Run service update is native through services.patch.",
                        "forceNewRevision defaults to true so image tag re-pushes can produce a new revision."
                      ])
                ]
              },
              resource: { id: spec.id, name, status, url },
              metadata: cloudRunReceiptMetadata(client, {
                operation: operation?.name,
                operationResource: publicServiceMetadata(operation),
                updateMask,
                revision
              })
            })
          : undefined;
        return {
          id: spec.id,
          provider,
          name,
          status,
          url,
          receipt,
          metadata: { operation: publicServiceMetadata(operation), service: publicServiceMetadata(service), updateMask, revision }
        };
      },
      rollback: async (spec: RollbackServiceSpec, context: AdapterContext): Promise<ServiceDeployment> => {
        const startedAt = new Date();
        rejectUnsupportedRollbackTraffic(spec.providerOptions);
        const client = getClient();
        const name = serviceName(client, spec.id);
        const service = await client.getService(name);
        const revision = spec.revision ?? (await previousRevision(client, name, service));
        const patch = await client.updateService(
          name,
          {
            name,
            traffic: [
              {
                type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION",
                revision,
                percent: 100
              }
            ]
          },
          ["traffic"],
          { forceNewRevision: false }
        );
        const operation = await client.waitOperation(patch, "service");
        const status = serviceOperationStatus(operation);
        const updated = status === "ready" ? await client.getService(name) : isService(operation.response) ? operation.response : service;
        const url = serviceUrl(updated, operation);
        const receipt = context.receipts
          ? context.createReceipt({
              type: "service.rollback",
              capabilityPath: "service.rollback",
              startedAt,
              policy: {
                decision: "allowed",
                applied: context.policy,
                notes: ["Cloud Run service rollback is native traffic migration to an existing revision."]
              },
              resource: { id: spec.id, name, status, url },
              metadata: cloudRunReceiptMetadata(client, { operation: operation.name, operationResource: publicServiceMetadata(operation), revision })
            })
          : undefined;
        return {
          id: spec.id,
          provider,
          name,
          status,
          url,
          receipt,
          metadata: { operation: publicServiceMetadata(operation), service: publicServiceMetadata(updated), revision }
        };
      },
      delete: async (spec: DeleteServiceSpec, context: AdapterContext): Promise<DeletedService> => {
        const startedAt = new Date();
        const client = getClient();
        const name = serviceName(client, spec.id);
        let alreadyAbsent = false;
        let waited: CloudRunOperation | undefined;
        let operation: CloudRunOperation | undefined;
        try {
          operation = await client.deleteService(name);
        } catch (error) {
          if (providerErrorStatus(error) !== 404) {
            throw error;
          }
          alreadyAbsent = true;
        }
        if (operation) {
          // operations.wait is best effort and may return before the deletion is done. deleted is
          // reported only for a done operation without error; otherwise PendingOperationError.
          waited = await client.awaitOperation(operation, { operation: "service.delete", resource: locate(client, "service", name) });
          if (waited.error) {
            throw new AdapterExecutionError("Cloud Run service deletion failed.", { operation: publicServiceMetadata(waited) });
          }
        }
        const receipt = context.receipts
          ? context.createReceipt({
              type: "service.delete",
              capabilityPath: "service.delete",
              startedAt,
              policy: {
                decision: "allowed",
                applied: context.policy,
                notes: [
                  "Cloud Run service deletion is native through the Admin API.",
                  ...(alreadyAbsent ? ["Service was already absent; delete treated as idempotent success."] : [])
                ]
              },
              resource: { id: spec.id, name, status: "deleted" },
              metadata: cloudRunReceiptMetadata(client, { operation: waited?.name, operationResource: publicServiceMetadata(waited) })
            })
          : undefined;
        return { id: spec.id, provider, name, status: "deleted", receipt };
      },
      logs: async (spec: ServiceLogsSpec, context: AdapterContext): Promise<ServiceLogsResult> => {
        const startedAt = new Date();
        const client = getClient();
        const filter = serviceLogFilter(client, spec);
        const { logs, nextCursor } = await fetchLogs(client, spec, context, filter, options.logRedactionEnv);
        const name = serviceName(client, spec.id);
        const receipt = context.receipts
          ? context.createReceipt({
              type: "service.logs",
              capabilityPath: "service.logs",
              startedAt,
              policy: {
                decision: "allowed",
                applied: context.policy,
                notes: ["Cloud Run service logs are read through Cloud Logging entries:list."]
              },
              resource: { id: spec.id, name },
              metadata: cloudRunReceiptMetadata(
                client,
                { filter, resourceNames: [`projects/${client.projectId}`], orderBy: "timestamp desc", pageSize: spec.limit },
                loggingApiVersion
              )
            })
          : undefined;
        return { id: spec.id, provider, name, logs, nextCursor, receipt, metadata: { filter } };
      }
    }
  };
}
