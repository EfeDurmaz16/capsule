import manifest from "../package.json" with { type: "json" };
import {
  AdapterExecutionError,
  CleanupFailureError,
  PartialEffectsError,
  PendingOperationError,
  UnknownOutcomeError,
  resourceLocator,
  capsuleOperationTags,
  providerRuntimeMetadata,
  type AdapterContext,
  type CapsuleAdapter,
  type CapabilityMap,
  type CancelJobResult,
  type CancelJobSpec,
  type DeletedService,
  type DeleteServiceSpec,
  type DeployServiceSpec,
  type JobRun,
  type JobStatusResult,
  type JobStatusSpec,
  type CleanupOutcome,
  type ResourceLocator,
  type RunJobSpec,
  type ServiceDeployment,
  type ServiceStatusResult,
  type ServiceStatusSpec
} from "@capsule-sdk/core";
import {
  AzureContainerAppsClient,
  azureContainerAppsResourcePath,
  resolveAzureContainerAppsTarget,
  type AzureContainerAppsClientOptions
} from "./azure-container-apps-client.js";

export interface AzureContainerAppsAdapterOptions extends AzureContainerAppsClientOptions {
  location?: string;
  environmentId?: string;
  workloadProfileName?: string;
}

interface AzureResource {
  id?: string;
  name?: string;
  properties?: {
    status?: string;
    provisioningState?: string;
    runningStatus?: string;
    configuration?: {
      ingress?: {
        fqdn?: string;
      };
    };
  };
}

interface AzureJobCleanupMetadata {
  action: "delete-generated-job";
  jobName: string;
  status: "deleted" | "pending" | "failed";
  resourceGroupName: string;
  subscriptionId: string;
  error?: string;
}

type CleanupAwareError = Error & { cleanup?: AzureJobCleanupMetadata };

const provider = "azure-container-apps";
const adapter = "azure-container-apps";
const adapterVersion = manifest.version;

export const azureContainerAppsCapabilities: CapabilityMap = {
  job: {
    run: "native",
    status: "native",
    cancel: "native",
    logs: "unsupported",
    artifacts: "unsupported",
    timeout: "experimental",
    env: "native",
    resources: "native"
  },
  service: {
    deploy: "native",
    update: "unsupported",
    delete: "native",
    status: "native",
    logs: "unsupported",
    url: "native",
    scale: "native",
    rollback: "unsupported",
    healthcheck: "unsupported",
    secrets: "unsupported"
  }
};

function required(name: string, value: string | undefined): string {
  if (!value) throw new AdapterExecutionError(`Azure Container Apps adapter requires ${name}.`);
  return value;
}

function resolvedLocation(options: AzureContainerAppsAdapterOptions): string | undefined {
  return options.location ?? process.env.AZURE_LOCATION;
}

function azureReceiptMetadata(
  client: AzureContainerAppsClient,
  options: AzureContainerAppsAdapterOptions,
  metadata: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ...providerRuntimeMetadata({
      providerApiVersion: client.apiVersion,
      providerRegion: resolvedLocation(options),
      adapterVersion
    }),
    ...metadata
  };
}

function env(env: Record<string, string> | undefined): Array<{ name: string; value: string }> | undefined {
  const entries = Object.entries(env ?? {});
  return entries.length > 0 ? entries.map(([name, value]) => ({ name, value })) : undefined;
}

function resources(spec: RunJobSpec | DeployServiceSpec) {
  return spec.resources ? { cpu: spec.resources.cpu, memory: spec.resources.memoryMb ? `${spec.resources.memoryMb / 1024}Gi` : undefined } : undefined;
}

function tagsWithOperationTag(
  labels: Record<string, string> | undefined,
  idempotencyKey: string | undefined,
  capabilityPath: string
): Record<string, string> | undefined {
  const merged = { ...(labels ?? {}), ...(capsuleOperationTags({ idempotencyKey, capabilityPath }) ?? {}) };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function serviceIngress(ports: NonNullable<DeployServiceSpec["ports"]>, apiVersion: string) {
  const [primary, ...extras] = ports;
  const privateExtras = extras.filter((port) => port.public === false);
  if (privateExtras.length > 0) {
    // ARM first added IngressPortMapping in 2023-05-02-preview.
    if (apiVersion < "2023-05-02-preview") {
      throw new AdapterExecutionError("Private secondary Azure ingress ports require ARM API version 2023-05-02-preview or newer.");
    }
    if (
      !primary?.port ||
      privateExtras.length > 5 ||
      privateExtras.some(({ port, protocol }) => protocol !== "tcp" || !Number.isInteger(port) || port < 1 || port > 65535 || port === 36985)
    ) {
      throw new AdapterExecutionError("Azure ingress requires a primary port and supports up to five valid private secondary TCP ports.");
    }
    if (privateExtras.some(({ port }) => ports.filter((entry) => entry.port === port).length > 1)) {
      throw new AdapterExecutionError("Azure ingress cannot map a private secondary port with a duplicate target.");
    }
  }
  if (!primary?.port) return undefined;
  return {
    external: primary.public ?? true,
    targetPort: primary.port,
    transport: primary.protocol === "tcp" ? "tcp" : "http",
    ...(privateExtras.length > 0
      ? {
          additionalPortMappings: privateExtras.map(({ port }) => ({ external: false, targetPort: port }))
        }
      : {})
  };
}

function serviceBody(spec: DeployServiceSpec, options: AzureContainerAppsAdapterOptions, apiVersion: string, environment: NodeJS.ProcessEnv) {
  const image = required("service image", spec.image);
  // The Container App template written below has no probes, so any healthcheck would be dropped.
  if (spec.healthcheck !== undefined) {
    throw new AdapterExecutionError("Azure Container Apps service.deploy does not implement healthcheck yet; omit spec.healthcheck.");
  }
  return {
    location: required("location", options.location ?? environment.AZURE_LOCATION),
    properties: {
      environmentId: required("environmentId", options.environmentId ?? environment.AZURE_CONTAINERAPPS_ENVIRONMENT_ID),
      workloadProfileName: options.workloadProfileName,
      configuration: {
        ingress: serviceIngress(spec.ports ?? [], apiVersion)
      },
      template: {
        containers: [
          {
            name: spec.name,
            image,
            env: env(spec.env),
            resources: resources(spec)
          }
        ],
        scale: spec.scale ? { minReplicas: spec.scale.min, maxReplicas: spec.scale.max } : undefined
      }
    },
    tags: tagsWithOperationTag(spec.labels, spec.idempotencyKey, "service.deploy")
  };
}

function prepareServiceDeployRequest(
  spec: DeployServiceSpec,
  options: AzureContainerAppsAdapterOptions,
  target: Pick<AzureContainerAppsClient, "subscriptionId" | "resourceGroupName" | "apiVersion">,
  environment = process.env
) {
  return {
    method: "PUT" as const,
    path: azureContainerAppsResourcePath(target, "containerApps", spec.name),
    body: serviceBody(spec, options, target.apiVersion, environment)
  };
}

/** @internal Request projection for configuration design. Account and resource fields are identifiers. */
export function inspectServiceDeployRequest(spec: DeployServiceSpec, options: AzureContainerAppsAdapterOptions, environment = process.env) {
  const target = resolveAzureContainerAppsTarget(options, environment);
  const request = prepareServiceDeployRequest(spec, options, target, environment);
  const { location, properties } = request.body;
  const ingress = properties.configuration.ingress;
  const accessToken = options.accessToken ?? environment.AZURE_ACCESS_TOKEN;
  return {
    method: request.method,
    path: request.path,
    endpointOrigin: new URL(target.baseUrl).origin,
    target: {
      subscriptionId: target.subscriptionId,
      resourceGroupName: target.resourceGroupName,
      location,
      environmentId: properties.environmentId
    },
    credentialSource: !accessToken ? "missing" : options.accessToken != null ? "adapter" : "environment",
    ingress,
    provenance: {
      endpointOrigin: options.baseUrl != null ? "adapter" : "default",
      apiVersion: options.apiVersion != null ? "adapter" : "default",
      subscriptionId: options.subscriptionId != null ? "adapter" : "environment",
      resourceGroupName: options.resourceGroupName != null ? "adapter" : "environment",
      location: options.location != null ? "adapter" : "environment",
      environmentId: options.environmentId != null ? "adapter" : "environment",
      ingress: ingress && {
        targetPort: "operation",
        external: spec.ports?.[0]?.public != null ? "operation" : "default",
        transport: spec.ports?.[0]?.protocol != null ? "operation" : "default",
        ...(ingress.additionalPortMappings ? { additionalPortMappings: "operation" } : {})
      }
    },
    ignored: {
      extraPorts: Math.max((spec.ports?.length ?? 0) - 1, 0) - (ingress?.additionalPortMappings?.length ?? 0),
      source: spec.source !== undefined,
      providerOptions: Object.keys(spec.providerOptions ?? {}).length
    }
  } as const;
}

function jobBody(spec: RunJobSpec, options: AzureContainerAppsAdapterOptions) {
  const command = Array.isArray(spec.command) ? spec.command : spec.command ? ["sh", "-lc", spec.command] : undefined;
  return {
    location: required("location", options.location ?? process.env.AZURE_LOCATION),
    properties: {
      environmentId: required("environmentId", options.environmentId ?? process.env.AZURE_CONTAINERAPPS_ENVIRONMENT_ID),
      configuration: {
        triggerType: "Manual",
        replicaTimeout: spec.timeoutMs ? Math.ceil(spec.timeoutMs / 1000) : undefined,
        replicaRetryLimit: 0
      },
      template: {
        containers: [
          {
            name: spec.name ?? "main",
            image: spec.image,
            command,
            env: env(spec.env),
            resources: resources(spec)
          }
        ]
      }
    },
    tags: tagsWithOperationTag(spec.labels, spec.idempotencyKey, "job.run")
  };
}

function resourceStatus(resource: AzureResource): ServiceDeployment["status"] {
  if (resource.properties?.runningStatus === "Stopped") return "failed";
  const state = resource.properties?.provisioningState;
  if (state === "Succeeded") return "ready";
  if (state === "Failed") return "failed";
  return "deploying";
}

function jobStatus(resource: AzureResource): JobRun["status"] {
  switch (resource.properties?.status ?? resource.properties?.runningStatus ?? resource.properties?.provisioningState) {
    case "Succeeded":
    case "Completed":
      return "succeeded";
    case "Failed":
      return "failed";
    case "Canceled":
    case "Cancelled":
    case "Stopped":
      return "cancelled";
    case "Pending":
      return "queued";
    case "Running":
    default:
      return "running";
  }
}

const armResourceId =
  /^\/subscriptions\/([^/?#]+)\/resourceGroups\/([^/?#]+)\/providers\/Microsoft\.App\/(containerApps|jobs)\/([^/?#]+)(?:\/executions\/([^/?#]+))?\/?$/i;

function plainName(value: string, what: string): string {
  if (!value || /[/?#\u0000-\u001f\u007f]/.test(value)) {
    throw new AdapterExecutionError(`Azure Container Apps ${what} ${JSON.stringify(value)} must be a resource name or a full ARM resource id.`);
  }
  return value;
}

// Resolves a plain name or a full ARM id. A full id must be in the configured subscription and
// resource group (compared case-insensitively, as ARM does); it is never trimmed to its name and
// re-addressed under this adapter's scope.
function scopedArmResource(
  client: AzureContainerAppsClient,
  id: string,
  kind: "containerApps" | "jobs" | "executions"
): { name: string; executionName?: string } {
  if (!id.startsWith("/subscriptions/")) {
    if (kind === "executions")
      throw new AdapterExecutionError("Azure Container Apps execution ids must be full ARM ids unless providerOptions.jobName is set.");
    return { name: plainName(id, kind === "jobs" ? "job" : "container app") };
  }
  const match = armResourceId.exec(id);
  const collection = match?.[3]?.toLowerCase();
  const shapeOk =
    match && (kind === "executions" ? collection === "jobs" && match[5] !== undefined : collection === kind.toLowerCase() && match[5] === undefined);
  if (!match || !shapeOk) {
    throw new AdapterExecutionError(
      `Azure Container Apps id ${JSON.stringify(id)} is not a valid ARM ${kind === "containerApps" ? "container app" : kind.slice(0, -1)} id.`
    );
  }
  const [, subscription, resourceGroup, , name, executionName] = match;
  if (
    decodeURIComponent(subscription!).toLowerCase() !== client.subscriptionId.toLowerCase() ||
    decodeURIComponent(resourceGroup!).toLowerCase() !== client.resourceGroupName.toLowerCase()
  ) {
    throw new AdapterExecutionError(
      `Azure Container Apps resource ${id} is outside the configured subscription ${client.subscriptionId} and resource group ${client.resourceGroupName}; use an adapter configured for that scope.`
    );
  }
  return { name: decodeURIComponent(name!), ...(executionName === undefined ? {} : { executionName: decodeURIComponent(executionName) }) };
}

function stringProviderOption(options: JobStatusSpec["providerOptions"], key: string): string | undefined {
  const value = options?.[key];
  return typeof value === "string" ? value : undefined;
}

function booleanProviderOption(options: RunJobSpec["providerOptions"], key: string): boolean {
  return options?.[key] === true;
}

function generatedJobName(): string {
  return `capsule-job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function azureErrorStatus(error: unknown): number | undefined {
  if (!(error instanceof AdapterExecutionError)) return undefined;
  const cause = error.cause;
  if (typeof cause !== "object" || cause === null) return undefined;
  const status = (cause as { status?: unknown }).status;
  if (typeof status === "number") return status;
  const classified = (cause as { providerError?: { status?: unknown } }).providerError;
  return typeof classified?.status === "number" ? classified.status : undefined;
}

async function requireNewUserNamedJob(client: AzureContainerAppsClient, jobName: string): Promise<void> {
  try {
    await client.request<AzureResource>({ path: client.resourcePath("jobs", jobName) });
  } catch (error) {
    if (azureErrorStatus(error) === 404) return;
    throw error;
  }
  throw new AdapterExecutionError(`Azure Container Apps job.run refuses to update existing Job ${jobName} without providerOptions.allowExistingJobUpdate.`);
}

function locate(client: AzureContainerAppsClient, kind: "containerApp" | "job", name: string): ResourceLocator {
  return resourceLocator({
    provider,
    kind,
    nativeId: name,
    scope: { subscriptionId: client.subscriptionId, resourceGroupName: client.resourceGroupName }
  });
}

// Deletes a Job this run generated after its execution failed to start. The delete is observed like
// service.delete: a 202 is not completion. A confirmed delete rethrows the start error with cleanup
// metadata; a delete still pending or failed is reported beside the start error, never as deleted.
async function cleanupGeneratedJobAfterStartFailure(client: AzureContainerAppsClient, jobName: string, startError: unknown): Promise<never> {
  const job = locate(client, "job", jobName);
  const cleanup: AzureJobCleanupMetadata = {
    action: "delete-generated-job",
    jobName,
    status: "deleted",
    resourceGroupName: client.resourceGroupName,
    subscriptionId: client.subscriptionId
  };
  let cleanupError: unknown;
  try {
    await client.deleteAndObserve(client.resourcePath("jobs", jobName), { operation: "job.run.cleanup", resource: job });
  } catch (error) {
    cleanupError = error;
    cleanup.status = error instanceof PendingOperationError ? "pending" : "failed";
    cleanup.error = error instanceof Error ? error.message : String(error);
  }
  const outcome: CleanupOutcome =
    cleanup.status === "deleted"
      ? { status: "succeeded", resources: [job] }
      : { status: cleanup.status, resources: [job], residual: [job], error: cleanupError };
  const effects = {
    operation: "job.run",
    // A start that timed out may have started an execution; a rejected start did not.
    outcome: startError instanceof UnknownOutcomeError ? ("unknown" as const) : ("failed" as const),
    resources: [job],
    primaryError: startError,
    cleanup: outcome
  };
  if (cleanup.status === "failed") {
    throw new CleanupFailureError("Azure Container Apps job cleanup failed after execution start failure.", cleanup, { operationError: startError }, effects);
  }
  if (cleanup.status === "pending") {
    const error = new PartialEffectsError("Azure Container Apps job cleanup is still pending after execution start failure.", effects);
    (error as unknown as CleanupAwareError).cleanup = cleanup;
    throw error;
  }
  if (startError instanceof Error) {
    (startError as CleanupAwareError).cleanup = cleanup;
    throw startError;
  }
  throw new AdapterExecutionError("Azure Container Apps job start failed.", { startError, cleanup });
}

function jobExecutionIdentity(client: AzureContainerAppsClient, spec: JobStatusSpec | CancelJobSpec): { jobName: string; executionName: string } {
  if (spec.id.startsWith("/subscriptions/")) {
    const { name, executionName } = scopedArmResource(client, spec.id, "executions");
    return { jobName: name, executionName: executionName! };
  }
  const jobName = stringProviderOption(spec.providerOptions, "jobName");
  if (!jobName) {
    throw new AdapterExecutionError("Azure Container Apps job execution operations require a full ARM execution id or providerOptions.jobName.");
  }
  return { jobName: plainName(jobName, "job"), executionName: plainName(spec.id, "execution") };
}

export function azureContainerApps(options: AzureContainerAppsAdapterOptions = {}): CapsuleAdapter {
  const getClient = () => new AzureContainerAppsClient(options);
  return {
    name: adapter,
    provider,
    capabilities: azureContainerAppsCapabilities,
    raw: {
      subscriptionId: options.subscriptionId,
      resourceGroupName: options.resourceGroupName,
      location: options.location,
      environmentId: options.environmentId
    },
    job: {
      run: async (spec: RunJobSpec, context: AdapterContext): Promise<JobRun> => {
        const startedAt = new Date();
        const policy = context.evaluatePolicy({ env: spec.env, timeoutMs: spec.timeoutMs });
        const client = getClient();
        const generatedJob = spec.name === undefined;
        const jobName = spec.name ?? generatedJobName();
        const allowExistingJobUpdate = booleanProviderOption(spec.providerOptions, "allowExistingJobUpdate");
        if (!generatedJob && !allowExistingJobUpdate) {
          await requireNewUserNamedJob(client, jobName);
        }
        const job = await client.request<AzureResource>({
          method: "PUT",
          path: client.resourcePath("jobs", jobName),
          body: jobBody(spec, options),
          headers: allowExistingJobUpdate ? undefined : { "if-none-match": "*" }
        });
        let execution: AzureResource;
        try {
          execution = await client.request<AzureResource>({ method: "POST", path: client.resourcePath("jobs", jobName, "/start") });
        } catch (error) {
          if (generatedJob) {
            await cleanupGeneratedJobAfterStartFailure(client, jobName, error);
          }
          throw error;
        }
        const id = execution.id ?? job.id ?? jobName;
        const receipt = context.receipts
          ? context.createReceipt({
              type: "job.run",
              capabilityPath: "job.run",
              startedAt,
              image: spec.image,
              command: Array.isArray(spec.command) ? spec.command : spec.command ? ["sh", "-lc", spec.command] : undefined,
              policy: {
                ...policy,
                notes: [
                  ...policy.notes,
                  "Azure Container Apps job.run creates a manual Container Apps Job, then starts an execution.",
                  "User-named Container Apps Jobs are not updated unless providerOptions.allowExistingJobUpdate is true.",
                  "Execution logs and artifact collection are not implemented yet."
                ]
              },
              resource: { id, name: job.name ?? jobName, status: execution.properties?.runningStatus ?? job.properties?.provisioningState ?? "running" },
              metadata: azureReceiptMetadata(client, options, {
                jobId: job.id,
                executionId: execution.id,
                resourceGroupName: client.resourceGroupName,
                subscriptionId: client.subscriptionId
              })
            })
          : undefined;
        return { id, provider, status: "running", receipt };
      },
      status: async (spec: JobStatusSpec, context: AdapterContext): Promise<JobStatusResult> => {
        const startedAt = new Date();
        const client = getClient();
        const { jobName, executionName } = jobExecutionIdentity(client, spec);
        const execution = await client.request<AzureResource>({ path: client.jobExecutionPath(jobName, executionName) });
        const status = jobStatus(execution);
        const id = execution.id ?? spec.id;
        const receipt = context.receipts
          ? context.createReceipt({
              type: "job.status",
              capabilityPath: "job.status",
              startedAt,
              policy: {
                decision: "allowed",
                applied: context.policy,
                notes: ["Azure Container Apps job status is read from the ARM job execution resource."]
              },
              resource: { id, name: execution.name ?? executionName, status },
              metadata: azureReceiptMetadata(client, options, {
                jobName,
                executionName,
                resourceGroupName: client.resourceGroupName,
                subscriptionId: client.subscriptionId,
                execution
              })
            })
          : undefined;
        return {
          id,
          provider,
          status,
          receipt,
          metadata: { jobName, executionName, execution }
        };
      },
      cancel: async (spec: CancelJobSpec, context: AdapterContext): Promise<CancelJobResult> => {
        const startedAt = new Date();
        const client = getClient();
        const { jobName, executionName } = jobExecutionIdentity(client, spec);
        await client.request<unknown>({ method: "POST", path: client.jobExecutionPath(jobName, executionName, "/stop") });
        const id = spec.id;
        const receipt = context.receipts
          ? context.createReceipt({
              type: "job.cancel",
              capabilityPath: "job.cancel",
              startedAt,
              policy: {
                decision: "allowed",
                applied: context.policy,
                notes: [
                  "Azure Container Apps job cancel maps to the ARM stop execution operation.",
                  "Azure Container Apps job.cancel stops an execution only; it does not delete the Container Apps Job resource."
                ]
              },
              resource: { id, name: executionName, status: "cancelling" },
              metadata: azureReceiptMetadata(client, options, {
                jobName,
                executionName,
                reason: spec.reason,
                cleanupScope: "execution-only",
                jobResourceDeleted: false,
                resourceGroupName: client.resourceGroupName,
                subscriptionId: client.subscriptionId
              })
            })
          : undefined;
        return {
          id,
          provider,
          status: "cancelling",
          receipt,
          metadata: { jobName, executionName, reason: spec.reason, cleanupScope: "execution-only", jobResourceDeleted: false }
        };
      }
    },
    service: {
      deploy: async (spec: DeployServiceSpec, context: AdapterContext): Promise<ServiceDeployment> => {
        const startedAt = new Date();
        const policy = context.evaluatePolicy({ env: spec.env });
        const client = getClient();
        const resource = await client.request<AzureResource>(prepareServiceDeployRequest(spec, options, client));
        const status = resourceStatus(resource);
        const id = resource.id ?? spec.name;
        const url = resource.properties?.configuration?.ingress?.fqdn ? `https://${resource.properties.configuration.ingress.fqdn}` : undefined;
        const receipt = context.receipts
          ? context.createReceipt({
              type: "service.deploy",
              capabilityPath: "service.deploy",
              startedAt,
              image: spec.image,
              policy: {
                ...policy,
                notes: [
                  ...policy.notes,
                  "Azure Container Apps service deploy is native through ARM createOrUpdate.",
                  "Ingress, registry, identity, secrets, and managed environment behavior remain Azure-specific.",
                  "Revision activate/deactivate APIs exist in ARM, but generic Capsule service rollback is not modeled by this adapter."
                ]
              },
              resource: { id, name: resource.name ?? spec.name, url, status },
              metadata: azureReceiptMetadata(client, options, {
                provisioningState: resource.properties?.provisioningState,
                resourceGroupName: client.resourceGroupName,
                subscriptionId: client.subscriptionId
              })
            })
          : undefined;
        return { id, provider, name: resource.name ?? spec.name, status, url, receipt };
      },
      status: async (spec: ServiceStatusSpec, context: AdapterContext): Promise<ServiceStatusResult> => {
        const startedAt = new Date();
        const client = getClient();
        const { name } = scopedArmResource(client, spec.id, "containerApps");
        const resource = await client.request<AzureResource>({ path: client.resourcePath("containerApps", name) });
        const status = resourceStatus(resource);
        const id = resource.id ?? spec.id;
        const url = resource.properties?.configuration?.ingress?.fqdn ? `https://${resource.properties.configuration.ingress.fqdn}` : undefined;
        const receipt = context.receipts
          ? context.createReceipt({
              type: "service.status",
              capabilityPath: "service.status",
              startedAt,
              policy: {
                decision: "allowed",
                applied: context.policy,
                notes: ["Azure Container Apps service status is read from the ARM Container App resource."]
              },
              resource: { id, name: resource.name ?? name, status, url },
              metadata: azureReceiptMetadata(client, options, { resourceGroupName: client.resourceGroupName, subscriptionId: client.subscriptionId, resource })
            })
          : undefined;
        return { id, provider, name: resource.name ?? name, status, url, receipt, metadata: { resource } };
      },
      delete: async (spec: DeleteServiceSpec, context: AdapterContext): Promise<DeletedService> => {
        const startedAt = new Date();
        const client = getClient();
        const { name } = scopedArmResource(client, spec.id, "containerApps");
        // ARM answers DELETE with 202 while deletion runs. deleted is reported only after the
        // operation is observed finished (or 200/204), else PendingOperationError.
        const outcome = await client.deleteAndObserve(client.resourcePath("containerApps", name), {
          operation: "service.delete",
          resource: locate(client, "containerApp", name)
        });
        const receipt = context.receipts
          ? context.createReceipt({
              type: "service.delete",
              capabilityPath: "service.delete",
              startedAt,
              policy: {
                decision: "allowed",
                applied: context.policy,
                notes: [
                  "Azure Container Apps service deletion maps to the ARM Container Apps delete operation.",
                  "deleted is reported only after the asynchronous ARM operation is observed finished."
                ]
              },
              resource: { id: spec.id, name, status: "deleted" },
              metadata: azureReceiptMetadata(client, options, {
                outcome,
                reason: spec.reason,
                force: spec.force,
                resourceGroupName: client.resourceGroupName,
                subscriptionId: client.subscriptionId
              })
            })
          : undefined;
        return { id: spec.id, provider, name, status: "deleted", receipt, metadata: { outcome, reason: spec.reason, force: spec.force } };
      }
    }
  };
}
