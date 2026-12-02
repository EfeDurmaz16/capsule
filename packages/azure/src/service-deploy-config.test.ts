import { Capsule } from "@capsule-sdk/core";
import { describe, expect, it, vi } from "vitest";
import { azureContainerApps } from "./azure-container-apps-adapter.js";
import { azureServiceDeployConfigSchema, parseAzureServiceDeployConfig, type AzureServiceDeployConfig } from "./service-deploy-config.js";

const minimal = { name: "my-api", image: "example.azurecr.io/team/my-api:release-1" } satisfies AzureServiceDeployConfig;

function fixture() {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ name: minimal.name, properties: { provisioningState: "Succeeded", runningStatus: "Running" } })
  );
  const capsule = new Capsule({
    adapter: azureContainerApps({
      subscriptionId: "00000000-0000-0000-0000-000000000001",
      resourceGroupName: "rg",
      location: "eastus",
      environmentId: "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg/providers/Microsoft.App/managedEnvironments/env",
      accessToken: "fixture-token",
      fetch
    })
  });
  return { capsule, fetch };
}

function deploy(capsule: Capsule, config: unknown) {
  return capsule.service.deploy(parseAzureServiceDeployConfig(config));
}

describe("Azure strict service deploy config", () => {
  it("requires explicit ingress visibility and forwards the default or requested transport", async () => {
    const { capsule, fetch } = fixture();
    const internal = { ...minimal, ingress: { port: 8080, visibility: "internal" } } satisfies AzureServiceDeployConfig;
    const external = { ...minimal, ingress: { port: 3000, visibility: "external", transport: "tcp" } } satisfies AzureServiceDeployConfig;
    for (const configuration of [internal, external, minimal]) {
      await expect(deploy(capsule, configuration)).resolves.toMatchObject({ provider: "azure-container-apps", status: "ready", name: minimal.name });
    }
    const requests = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).properties.configuration);
    expect(requests).toEqual([
      { ingress: { targetPort: 8080, external: false, transport: "http" } },
      { ingress: { targetPort: 3000, external: true, transport: "tcp" } },
      {}
    ]);
    expect(azureServiceDeployConfigSchema.properties.ingress.properties.transport.default).toBe("http");
  });

  it.each([
    [{ name: "a" }, /valid Azure/],
    [{ name: "two--dashes" }, /valid Azure/],
    [{ name: "a".repeat(33) }, /valid Azure/],
    [{ image: "image@sha256:broken" }, /image reference/],
    [{ image: "registry.example/team//app" }, /image reference/],
    [{ port: 8080 }, /unsupported field/],
    [{ ingress: null }, /ingress must be an object/],
    [{ ingress: { port: 8080 } }, /visibility must be/],
    [{ ingress: { port: 8080, visibility: "public" } }, /visibility must be/],
    [{ ingress: { port: 65536, visibility: "internal" } }, /ingress.port must be an integer/],
    [{ ingress: { port: 8080, visibility: "internal", transport: "http2" } }, /transport must be/],
    [{ ingress: { port: 8080, visibility: "internal", unknown: true } }, /unsupported field/]
  ])("rejects %j before any request", (patch, error) => {
    const { capsule, fetch } = fixture();
    expect(() => deploy(capsule, { ...minimal, ...patch })).toThrow(error);
    expect(fetch).not.toHaveBeenCalled();
  });
});
