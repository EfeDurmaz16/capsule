import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
import { Capsule, type DeployServiceSpec } from "@capsule-sdk/core";
import { inspectServiceDeployRequest } from "./azure-container-apps-adapter.js";
import { azureContainerApps } from "./index.js";

afterEach(() => vi.unstubAllEnvs());

const environment = {
  AZURE_SUBSCRIPTION_ID: "env-subscription",
  AZURE_RESOURCE_GROUP: "env-group",
  AZURE_LOCATION: "eastus",
  AZURE_CONTAINERAPPS_ENVIRONMENT_ID: "/managedEnvironments/example",
  AZURE_ACCESS_TOKEN: "fake-token-sentinel"
};

const cases: Array<{ ports: DeployServiceSpec["ports"]; ingress: unknown }> = [
  { ports: [{ port: 8080 }, { port: 9090, public: false }], ingress: { external: true, targetPort: 8080, transport: "http" } },
  { ports: [{ port: 6379, public: false, protocol: "tcp" }], ingress: { external: false, targetPort: 6379, transport: "tcp" } },
  { ports: undefined, ingress: undefined }
];

test.each(cases)("matches the serialized ARM deploy request for $ports", async ({ ports, ingress }) => {
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    req.setEncoding("utf8");
    let payload = "";
    for await (const chunk of req) payload += String(chunk);
    requests.push({ method: req.method, path: req.url, body: JSON.parse(payload) as unknown });
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: "api", properties: { provisioningState: "Succeeded" } }));
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
    const options = {
      baseUrl: `http://127.0.0.1:${address.port}`,
      subscriptionId: "explicit-subscription"
    };
    const spec: DeployServiceSpec = {
      name: "api",
      image: "image-sentinel",
      ports,
      env: { EXAMPLE: "environment-value-sentinel" },
      labels: { example: "label-value-sentinel" },
      source: { path: "source-path-sentinel" },
      providerOptions: { ignored: "ignored-option-sentinel" }
    };
    const plan = inspectServiceDeployRequest(spec, options);
    expect(requests).toEqual([]);
    expect(plan).toMatchObject({
      endpointOrigin: options.baseUrl,
      target: {
        subscriptionId: "explicit-subscription",
        resourceGroupName: "env-group",
        location: "eastus",
        environmentId: "/managedEnvironments/example"
      },
      credentialSource: "environment",
      ingress,
      ignored: { extraPorts: Math.max((ports?.length ?? 0) - 1, 0), source: true, providerOptions: 1 },
      provenance: {
        endpointOrigin: "adapter",
        apiVersion: "default",
        subscriptionId: "adapter",
        resourceGroupName: "environment",
        location: "environment",
        environmentId: "environment",
        ingress: ingress && {
          targetPort: "operation",
          external: ports?.[0]?.public === undefined ? "default" : "operation",
          transport: ports?.[0]?.protocol === undefined ? "default" : "operation"
        }
      }
    });
    expect(JSON.stringify(plan)).not.toContain("sentinel");
    const capsule = new Capsule({ adapter: azureContainerApps(options) });
    await expect(capsule.service.deploy(spec)).resolves.toMatchObject({ status: "ready" });
    expect(requests).toEqual([
      {
        method: "PUT",
        path: "/subscriptions/explicit-subscription/resourceGroups/env-group/providers/Microsoft.App/containerApps/api?api-version=2025-07-01",
        body: {
          location: plan.target.location,
          properties: {
            environmentId: plan.target.environmentId,
            configuration: ingress ? { ingress: plan.ingress } : {},
            template: { containers: [{ name: "api", image: "image-sentinel", env: [{ name: "EXAMPLE", value: "environment-value-sentinel" }] }] }
          },
          tags: { example: "label-value-sentinel" }
        }
      }
    ]);
    expect(requests[0]).toMatchObject({ method: plan.method, path: plan.path });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test("inspects without credentials and projects only the origin of an overridden endpoint", () => {
  const plan = inspectServiceDeployRequest(
    { name: "api", image: "image-sentinel" },
    { baseUrl: "https://user:credential-sentinel@example.test/endpoint-sentinel" },
    { ...environment, AZURE_ACCESS_TOKEN: "" }
  );
  expect(plan.credentialSource).toBe("missing");
  expect(plan.endpointOrigin).toBe("https://example.test");
  expect(JSON.stringify(plan)).not.toContain("sentinel");
});
