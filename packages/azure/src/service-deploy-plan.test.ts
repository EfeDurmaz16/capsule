import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
import { Capsule, type DeployServiceSpec } from "@capsule-sdk/core";
import { inspectServiceDeployRequest } from "./azure-container-apps-adapter.js";
import { azureContainerApps } from "./index.js";

import { observeAzureServiceDeploy, planAzureServiceDeploy } from "./index.js";

afterEach(() => vi.unstubAllEnvs());

const environment = {
  AZURE_SUBSCRIPTION_ID: "env-subscription",
  AZURE_RESOURCE_GROUP: "env-group",
  AZURE_LOCATION: "eastus",
  AZURE_CONTAINERAPPS_ENVIRONMENT_ID: "/managedEnvironments/example",
  AZURE_ACCESS_TOKEN: "fake-token-sentinel"
};

const cases: Array<{ ports: DeployServiceSpec["ports"]; ingress: unknown; ignoredExtraPorts?: number }> = [
  {
    ports: [{ port: 8080 }, { port: 9090, public: false, protocol: "tcp" }, { port: 9091 }],
    ingress: { external: true, targetPort: 8080, transport: "http", additionalPortMappings: [{ external: false, targetPort: 9090 }] },
    ignoredExtraPorts: 1
  },
  {
    ports: [{ port: 8080 }, { port: 9090, public: true, protocol: "tcp" }],
    ingress: { external: true, targetPort: 8080, transport: "http" },
    ignoredExtraPorts: 1
  },
  { ports: [{ port: 6379, public: false, protocol: "tcp" }], ingress: { external: false, targetPort: 6379, transport: "tcp" } },
  { ports: undefined, ingress: undefined }
];

test.each(cases)("matches the serialized ARM deploy request for $ports", async ({ ports, ingress, ignoredExtraPorts = 0 }) => {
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
      ignored: { extraPorts: ignoredExtraPorts, source: true, providerOptions: 1 },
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
          transport: ports?.[0]?.protocol === undefined ? "default" : "operation",
          ...(ports?.some(({ public: external, protocol }, index) => index > 0 && external === false && protocol === "tcp")
            ? { additionalPortMappings: "operation" }
            : {})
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

const refused: Array<{ ports: DeployServiceSpec["ports"]; apiVersion?: string; message: string }> = [
  {
    ports: [{ port: 8080 }, { port: 9090, public: false }],
    message: "supports up to five valid private secondary TCP ports"
  },
  {
    ports: [{ port: 8080 }, { port: 8080, public: false, protocol: "tcp" }],
    message: "cannot map a private secondary port with a duplicate target"
  },
  {
    ports: [{ port: 8080 }, { port: 9090, public: false, protocol: "tcp" }],
    apiVersion: "2023-05-01",
    message: "require ARM API version 2023-05-02-preview or newer"
  }
];

test.each(refused)("rejects unsupported private ingress before sending a request ($message)", async ({ ports, apiVersion, message }) => {
  for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
  const fetch = vi.fn<typeof globalThis.fetch>();
  const options = { apiVersion, fetch };
  const spec = { name: "api", image: "example", ports };

  expect(() => inspectServiceDeployRequest(spec, options)).toThrow(message);
  const capsule = new Capsule({ adapter: azureContainerApps(options) });
  await expect(capsule.service.deploy(spec)).rejects.toThrow(message);
  expect(fetch).not.toHaveBeenCalled();
});

test("projects and reads back the exact ARM target without exposing response data", async () => {
  const options = {
    subscriptionId: "example",
    resourceGroupName: "rg",
    location: "eastus",
    environmentId: "/managedEnvironments/example",
    accessToken: "access-sentinel",
    fetch: vi.fn<typeof globalThis.fetch>()
  };
  const config = { name: "api", image: "image-sentinel", ingress: { port: 8080, visibility: "internal" } };
  const plan = planAzureServiceDeploy(config, options);
  expect(plan.ingress).toEqual({ external: false, targetPort: 8080, transport: "http" });
  expect(JSON.stringify(plan)).not.toContain("sentinel");
  expect(options.fetch).not.toHaveBeenCalled();
  options.fetch.mockResolvedValue(
    new Response(
      JSON.stringify({
        id: plan.path.split("?")[0],
        location: "eastus",
        properties: {
          environmentId: options.environmentId,
          configuration: { ingress: { external: true, targetPort: 8080, transport: "http" } },
          secret: "readback-sentinel"
        }
      })
    )
  );
  await expect(observeAzureServiceDeploy(config, options)).resolves.toEqual({
    target: "match",
    location: "match",
    environment: "match",
    ingress: "mismatch"
  });
  expect(String(options.fetch.mock.calls[0]?.[0])).toContain(plan.path);
  await expect(observeAzureServiceDeploy({ ...config, ttl: 60 }, options)).rejects.toThrow(/unsupported field/);
  expect(options.fetch).toHaveBeenCalledTimes(1);
  options.fetch.mockResolvedValue(new Response(JSON.stringify({ id: "/different/application" })));
  await expect(observeAzureServiceDeploy(config, options)).resolves.toEqual({
    target: "mismatch",
    location: "unreported",
    environment: "unreported",
    ingress: "unreported"
  });
  options.fetch.mockResolvedValue(new Response(JSON.stringify({ error: { message: "readback-sentinel" } }), { status: 403 }));
  const failedRead = observeAzureServiceDeploy(config, options);
  await expect(failedRead).rejects.toThrow(/status 403/);
  await expect(failedRead).rejects.not.toThrow("readback-sentinel");
});
