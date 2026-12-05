import { inspectServiceDeployRequest, type AzureContainerAppsAdapterOptions } from "./azure-container-apps-adapter.js";
import { AzureContainerAppsClient } from "./azure-container-apps-client.js";
import { parseAzureServiceDeployConfig } from "./service-deploy-config.js";

/** Preview the allowlisted settings sent by a strict Azure Container Apps deployment. */
export function planAzureServiceDeploy(config: unknown, options: AzureContainerAppsAdapterOptions = {}) {
  return inspectServiceDeployRequest(parseAzureServiceDeployConfig(config), options);
}

type AzureServiceReadback = {
  id?: string;
  location?: string;
  properties?: {
    environmentId?: string;
    configuration?: {
      ingress?: { external?: boolean; targetPort?: number; transport?: string };
    };
  };
};

function compareIdentifier(expected: string, observed: string | undefined) {
  if (typeof observed !== "string") return "unreported";
  return observed.toLowerCase() === expected.toLowerCase() ? "match" : "mismatch";
}

/** Read back explicitly configured service settings without returning the underlying ARM resource. */
export async function observeAzureServiceDeploy(config: unknown, options: AzureContainerAppsAdapterOptions = {}) {
  const plan = planAzureServiceDeploy(config, options);
  const resource = await new AzureContainerAppsClient(options).request<AzureServiceReadback>({ path: plan.path, hideErrorBody: true });
  const target = compareIdentifier(plan.path.split("?")[0] ?? plan.path, resource?.id);
  const ingress = resource?.properties?.configuration?.ingress;
  return {
    target,
    location: target === "match" ? compareIdentifier(plan.target.location, resource.location) : "unreported",
    environment: target === "match" ? compareIdentifier(plan.target.environmentId, resource.properties?.environmentId) : "unreported",
    ingress: !plan.ingress
      ? "unspecified"
      : target !== "match" || typeof ingress?.external !== "boolean" || typeof ingress.targetPort !== "number" || typeof ingress.transport !== "string"
        ? "unreported"
        : ingress.external === plan.ingress.external && ingress.targetPort === plan.ingress.targetPort && ingress.transport === plan.ingress.transport
          ? "match"
          : "mismatch"
  } as const;
}
