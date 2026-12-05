import { serviceBody, serviceSecretEnv, type CloudRunAdapterOptions } from "./cloud-run-adapter.js";
import { CloudRunClient, cloudRunServiceCreateRequest, defaultCloudRunBaseUrl } from "./cloud-run-client.js";
import { parseCloudRunServiceDeployConfig } from "./service-deploy-config.js";

/** Preview the allowlisted settings sent by a strict Cloud Run service deployment. */
export function planCloudRunServiceDeploy(config: unknown, options: CloudRunAdapterOptions = {}) {
  const spec = parseCloudRunServiceDeployConfig(config);
  const client = new CloudRunClient(options);
  const body = serviceBody(spec, serviceSecretEnv(spec));
  const request = cloudRunServiceCreateRequest(client.parent(), spec.name, body);
  const container = body.template.containers[0];
  const port = container?.ports?.[0];
  return {
    method: request.method,
    path: request.path,
    serviceId: request.query.serviceId,
    endpointOrigin: new URL(options.baseUrl ?? defaultCloudRunBaseUrl).origin,
    target: { projectId: client.projectId, location: client.location },
    credentials: options.accessToken ? "explicit-access-token" : "application-default",
    port: port?.containerPort,
    portName: port?.name,
    ingress: "provider-default",
    environment: {
      inline: container?.env.filter((entry) => "value" in entry).length ?? 0,
      secretReferences: container?.env.filter((entry) => "valueSource" in entry).length ?? 0
    },
    provenance: {
      target: "adapter-options",
      endpoint: options.baseUrl === undefined ? "adapter-default" : "adapter-options",
      port: port === undefined ? "provider-default" : "operation-config"
    }
  } as const;
}

/** Read back explicitly configured service settings without exposing response data or secrets. */
export async function observeCloudRunServiceDeploy(config: unknown, options: CloudRunAdapterOptions = {}) {
  const plan = planCloudRunServiceDeploy(config, options);
  const client = new CloudRunClient(options);
  const name = client.resource("services", plan.serviceId);
  const service = await client.getService(name);
  const expectedNames = [name];
  if (options.projectNumber !== undefined) {
    expectedNames.push(`projects/${options.projectNumber}/locations/${client.location}/services/${plan.serviceId}`);
  }
  const target = typeof service?.name !== "string" ? "unreported" : expectedNames.includes(service.name) ? "match" : "mismatch";
  const containers = service?.template?.containers;
  const container: unknown = Array.isArray(containers) ? containers[0] : undefined;
  const ports = typeof container === "object" && container !== null && "ports" in container ? container.ports : undefined;
  const port: unknown = Array.isArray(ports) ? ports[0] : undefined;
  const observed = typeof port === "object" && port !== null && "containerPort" in port ? port.containerPort : undefined;
  return {
    target,
    port:
      plan.port === undefined
        ? "unspecified"
        : target !== "match" || typeof observed !== "number"
          ? "unreported"
          : observed === plan.port
            ? "match"
            : "mismatch"
  } as const;
}
