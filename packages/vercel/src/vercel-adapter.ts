import manifest from "../package.json" with { type: "json" };
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import {
  AdapterExecutionError,
  providerRuntimeMetadata,
  type AdapterContext,
  type CapsuleAdapter,
  type CapabilityMap,
  type DeployEdgeSpec,
  type EdgeDeployment,
  type EdgeLogsResult,
  type EdgeLogsSpec,
  type EdgeRelease,
  type EdgeStatusResult,
  type EdgeStatusSpec,
  type LogEntry,
  type ProviderOptions,
  type ProviderOptionValue,
  type ReleaseEdgeVersionSpec,
  resolveCaptureBounds
} from "@capsule-sdk/core";
import { VercelClient, type VercelClientOptions, type VercelDeploymentEvent, type VercelRuntimeLog, type VercelRuntimeLogRead } from "./vercel-client.js";

export interface VercelAdapterOptions extends VercelClientOptions {
  project?: string;
  projectId?: string;
  target?: "production" | "staging" | "preview" | string;
}

const provider = "vercel";
const adapter = "vercel";
const adapterVersion = manifest.version;

export const vercelCapabilities: CapabilityMap = {
  sandbox: {
    create: "unsupported",
    exec: "unsupported",
    fileRead: "unsupported",
    fileWrite: "unsupported",
    fileList: "unsupported",
    destroy: "unsupported"
  },
  job: {
    run: "unsupported",
    status: "unsupported",
    cancel: "unsupported",
    logs: "unsupported",
    artifacts: "unsupported",
    timeout: "unsupported",
    env: "unsupported"
  },
  service: {
    deploy: "unsupported",
    update: "unsupported",
    delete: "unsupported",
    status: "unsupported",
    logs: "unsupported",
    url: "unsupported"
  },
  edge: {
    deploy: "native",
    version: "unsupported",
    status: "native",
    release: "native",
    rollback: "unsupported",
    routes: "unsupported",
    bindings: "unsupported",
    logs: "native",
    url: "native"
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

function statusFromReadyState(readyState: string | undefined): EdgeDeployment["status"] {
  if (readyState === "ERROR" || readyState === "CANCELED") return "failed";
  if (readyState === "READY") return "ready";
  return "deploying";
}

function deploymentUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  return url.startsWith("http://") || url.startsWith("https://") ? url : `https://${url}`;
}

function vercelReceiptMetadata(providerApiVersion: string, metadata: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...providerRuntimeMetadata({ providerApiVersion, adapterVersion }),
    ...metadata
  };
}

function millis(input: string | undefined): number | undefined {
  if (!input) return undefined;
  const parsed = Date.parse(input);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function stringOption(value: ProviderOptionValue | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function booleanOption(value: ProviderOptionValue | undefined): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function timestamp(ms: number | undefined): string {
  return new Date(ms ?? Date.now()).toISOString();
}

function deploymentEventMessage(event: VercelDeploymentEvent): string {
  return (
    event.payload?.text ?? event.payload?.message ?? event.payload?.info?.step ?? event.payload?.info?.readyState ?? event.type ?? "Vercel deployment event"
  );
}

const secretOptionKey = /(api[-_]?key|auth|credential|password|private[-_]?key|secret|token)/i;

function logStreamFromEvent(event: VercelDeploymentEvent): LogEntry["stream"] {
  const type = event.type?.toLowerCase();
  if (type === "stdout") return "stdout";
  if (type === "stderr" || type === "fatal" || type === "error") return "stderr";
  return logStreamFromStatus(event.payload?.statusCode);
}

function logStreamFromStatus(statusCode: number | undefined): LogEntry["stream"] {
  return statusCode !== undefined && statusCode >= 400 ? "stderr" : "system";
}

function collectSensitiveProviderOptionValues(providerOptions: ProviderOptions | undefined): string[] {
  const values: string[] = [];
  const visit = (key: string, value: ProviderOptionValue): void => {
    if (secretOptionKey.test(key) && typeof value === "string" && value.length > 0) {
      values.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(key, item);
      return;
    }
    if (value && typeof value === "object") {
      for (const [childKey, childValue] of Object.entries(value)) visit(childKey, childValue);
    }
  };
  for (const [key, value] of Object.entries(providerOptions ?? {})) visit(key, value);
  return values;
}

function redactProviderOptionValues(logs: LogEntry[], providerOptions: ProviderOptions | undefined): LogEntry[] {
  const secrets = collectSensitiveProviderOptionValues(providerOptions);
  if (secrets.length === 0) return logs;
  return logs.map((entry) => ({
    ...entry,
    message: secrets.reduce((message, secret) => message.split(secret).join("[REDACTED]"), entry.message)
  }));
}

function logsFromDeploymentEvents(events: VercelDeploymentEvent[]): LogEntry[] {
  return events.map((event) => ({
    timestamp: timestamp(event.payload?.created ?? event.payload?.date ?? event.created),
    stream: logStreamFromEvent(event),
    message: deploymentEventMessage(event)
  }));
}

function logsFromRuntimeLogs(logs: VercelRuntimeLog[]): LogEntry[] {
  return logs.map((log) => ({
    timestamp: timestamp(log.timestampInMs),
    stream: log.level === "error" ? "stderr" : "stdout",
    message: log.message ?? log.source ?? "Vercel runtime log"
  }));
}

async function inlineFile(spec: DeployEdgeSpec): Promise<{ file: string; data: string; encoding: "utf-8" }> {
  if (!spec.source?.path) {
    throw new AdapterExecutionError("Vercel edge.deploy requires source.path for the first inline deployment adapter.");
  }
  const file = spec.source.entrypoint ?? basename(spec.source.path);
  const data = await readFile(spec.source.path, "utf8");
  return { file, data, encoding: "utf-8" };
}

export function vercel(options: VercelAdapterOptions = {}): CapsuleAdapter {
  const getClient = () => new VercelClient(options);
  return {
    name: adapter,
    provider,
    capabilities: vercelCapabilities,
    raw: { baseUrl: options.baseUrl ?? "https://api.vercel.com", teamId: options.teamId, slug: options.slug },
    edge: {
      deploy: async (spec: DeployEdgeSpec, context: AdapterContext): Promise<EdgeDeployment> => {
        context.evaluatePolicy({ env: spec.env });
        const startedAt = new Date();
        if (spec.env && Object.keys(spec.env).length > 0) {
          throw new AdapterExecutionError("Vercel adapter does not create deployment environment variables yet; configure project env separately.");
        }
        const client = getClient();
        const file = await inlineFile(spec);
        const deployment = await client.createDeployment({
          name: spec.name,
          project: options.project,
          target: options.target ?? "preview",
          files: [file],
          meta: {
            capsule: "true",
            ...(spec.source?.repo ? { repo: spec.source.repo } : {}),
            ...(spec.source?.ref ? { ref: spec.source.ref } : {})
          }
        });
        const status = statusFromReadyState(deployment.readyState);
        const url = deploymentUrl(deployment.url);
        const receipt = context.receipts
          ? context.createReceipt({
              type: "edge.deploy",
              capabilityPath: "edge.deploy",
              startedAt,
              source: spec.source,
              policy: {
                decision: "allowed",
                applied: context.policy,
                notes: [
                  "Vercel deployment creation is native.",
                  "This first adapter uses inline deployment files; large project uploads should use Vercel file upload/SHA flow.",
                  "Environment variables, aliases, domains, logs, and rollback are not modified."
                ]
              },
              resource: { id: deployment.id, name: deployment.name ?? spec.name, status, url },
              metadata: vercelReceiptMetadata("v13", {
                readyState: deployment.readyState,
                inspectorUrl: deployment.inspectorUrl,
                target: options.target ?? "preview"
              })
            })
          : undefined;
        return { id: deployment.id, provider, name: deployment.name ?? spec.name, status, url, receipt };
      },
      status: async (spec: EdgeStatusSpec, context: AdapterContext): Promise<EdgeStatusResult> => {
        const startedAt = new Date();
        const deployment = await getClient().getDeployment(spec.id);
        const status = statusFromReadyState(deployment.readyState);
        const url = deploymentUrl(deployment.url);
        const receipt = context.receipts
          ? context.createReceipt({
              type: "edge.status",
              capabilityPath: "edge.status",
              startedAt,
              policy: {
                decision: "allowed",
                applied: context.policy,
                notes: ["Vercel deployment status is read from the deployments API."]
              },
              resource: { id: deployment.id, name: deployment.name, status, url },
              metadata: vercelReceiptMetadata("v13", {
                readyState: deployment.readyState,
                inspectorUrl: deployment.inspectorUrl,
                createdAt: deployment.createdAt
              })
            })
          : undefined;
        return { id: deployment.id, provider, name: deployment.name, status, url, receipt, metadata: { readyState: deployment.readyState, deployment } };
      },
      release: async (spec: ReleaseEdgeVersionSpec, context: AdapterContext): Promise<EdgeRelease> => {
        const startedAt = new Date();
        const deploymentId = spec.deploymentId ?? spec.versionId;
        const alias = spec.alias ?? spec.routes?.[0];
        if (!alias) {
          throw new AdapterExecutionError("Vercel edge.release requires spec.alias or the first spec.routes entry.");
        }
        if (spec.traffic !== undefined && spec.traffic !== 100) {
          throw new AdapterExecutionError("Vercel edge.release only supports full alias moves today; traffic splits are not implemented.");
        }
        const result = await getClient().assignAlias(deploymentId, { alias, redirect: spec.redirect });
        const url = deploymentUrl(result.alias) ?? `https://${result.alias}`;
        const receipt = context.receipts
          ? context.createReceipt({
              type: "edge.release",
              capabilityPath: "edge.release",
              startedAt,
              policy: {
                decision: "allowed",
                applied: context.policy,
                notes: [
                  "Vercel alias assignment is native and moves the alias from any previous deployment.",
                  "Traffic splits are rejected until Capsule models Vercel canary or split-release semantics explicitly."
                ]
              },
              resource: { id: result.uid, name: result.alias, status: "ready", url },
              metadata: vercelReceiptMetadata("v2", { deploymentId, oldDeploymentId: result.oldDeploymentId, created: result.created })
            })
          : undefined;
        return {
          id: result.uid,
          provider,
          versionId: spec.versionId,
          deploymentId,
          alias: result.alias,
          status: "ready",
          url,
          receipt,
          metadata: { oldDeploymentId: result.oldDeploymentId, created: result.created }
        };
      },
      logs: async (spec: EdgeLogsSpec, context: AdapterContext): Promise<EdgeLogsResult> => {
        const startedAt = new Date();
        const client = getClient();
        const api = stringOption(spec.providerOptions?.api) ?? stringOption(spec.providerOptions?.logsApi) ?? "deployment-events";
        const useRuntimeLogs = api === "runtime" || booleanOption(spec.providerOptions?.runtimeLogs) === true;
        const projectId = stringOption(spec.providerOptions?.projectId) ?? options.projectId;
        if (spec.follow) {
          throw new AdapterExecutionError("Vercel edge.logs follow mode is not supported yet; call logs again to fetch newer entries.");
        }
        if (useRuntimeLogs && !projectId) {
          throw new AdapterExecutionError("Vercel runtime logs require providerOptions.projectId or adapter projectId.");
        }
        if (useRuntimeLogs && (spec.since !== undefined || spec.until !== undefined)) {
          // The runtime logs endpoint is a live stream from the time of the request; it has no history query,
          // so a since/until range cannot be honored and is rejected instead of being silently ignored (EDGE-03).
          throw new AdapterExecutionError(
            "Vercel runtime logs are a live stream without a history range; since and until are not supported. Omit them, or use the deployment-events API."
          );
        }
        let runtimeRead: VercelRuntimeLogRead | undefined;
        if (useRuntimeLogs && projectId) {
          // limit is the caller's record cap and lowers bounds.maxRecords; both are enforced while reading.
          const bounds = resolveCaptureBounds(spec.bounds, spec.limit === undefined ? {} : { maxRecords: spec.limit });
          runtimeRead = await client.readRuntimeLogs({ projectId, deploymentId: spec.id, bounds });
        }
        const logs = redactProviderOptionValues(
          runtimeRead
            ? logsFromRuntimeLogs(runtimeRead.logs)
            : logsFromDeploymentEvents(
                await client.getDeploymentEvents({
                  idOrUrl: spec.id,
                  since: millis(spec.since),
                  until: millis(spec.until),
                  limit: spec.limit
                })
              ),
          spec.providerOptions
        );
        const runtimeMetadata = runtimeRead
          ? {
              endedBy: runtimeRead.endedBy,
              malformedRecords: runtimeRead.malformedRecords,
              appliedConstraints: { limit: spec.limit, enforcedBy: "capsule", truncation: runtimeRead.truncation }
            }
          : { appliedConstraints: { since: spec.since, until: spec.until, limit: spec.limit, enforcedBy: "vercel" } };
        const receipt = context.receipts
          ? context.createReceipt({
              type: "edge.logs",
              capabilityPath: "edge.logs",
              startedAt,
              providerOptions: spec.providerOptions,
              policy: {
                decision: "allowed",
                applied: context.policy,
                notes: [
                  useRuntimeLogs
                    ? "Vercel runtime logs are read incrementally from the live runtime logs stream and stop at the record, byte or deadline bound; since and until are not supported."
                    : "Vercel deployment logs are read from the deployment events API; since, until and limit are applied by Vercel.",
                  "Vercel follow-mode log streaming is intentionally rejected until Capsule exposes bounded streaming semantics."
                ]
              },
              resource: { id: spec.id },
              metadata: vercelReceiptMetadata(useRuntimeLogs ? "v1" : "v3", {
                api: useRuntimeLogs ? "runtime" : "deployment-events",
                since: spec.since,
                until: spec.until,
                limit: spec.limit,
                follow: spec.follow,
                ...runtimeMetadata
              })
            })
          : undefined;
        return {
          id: spec.id,
          provider,
          logs,
          ...(runtimeRead ? { truncation: runtimeRead.truncation } : {}),
          receipt,
          metadata: { api: useRuntimeLogs ? "runtime" : "deployment-events", ...runtimeMetadata }
        };
      }
    }
  };
}
