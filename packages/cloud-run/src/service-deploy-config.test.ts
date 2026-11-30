import { Capsule } from "@capsule-sdk/core";
import { describe, expect, it, vi } from "vitest";
import { cloudRun } from "./cloud-run-adapter.js";
import { cloudRunServiceDeployConfigSchema, parseCloudRunServiceDeployConfig, type CloudRunServiceDeployConfig } from "./service-deploy-config.js";

const image = `us-docker.pkg.dev/project/web/api@sha256:${"a".repeat(64)}`;
const minimal = { name: "hello-api", image } satisfies CloudRunServiceDeployConfig;
const token = { secret: "projects/123456789/secrets/service-token", version: "active" };

function fixture() {
  const service = { name: `projects/proj/locations/us-central1/services/${minimal.name}`, uri: "https://api.example" };
  const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) =>
    Response.json(init?.method === "POST" ? { name: "operations/service", done: true, response: service } : service)
  );
  const capsule = new Capsule({ adapter: cloudRun({ projectId: "proj", location: "us-central1", accessToken: "fixture-token", fetch }) });
  return { capsule, fetch };
}

function deploy(capsule: Capsule, config: unknown) {
  return capsule.service.deploy(parseCloudRunServiceDeployConfig(config));
}

describe("Cloud Run strict service deploy config", () => {
  it("maps the documented input to the real adapter request", async () => {
    const { capsule, fetch } = fixture();
    const input = { ...minimal, port: 8080, env: { MODE: "test" }, secretEnv: { TOKEN: token } } satisfies CloudRunServiceDeployConfig;
    const result = await deploy(capsule, input);
    expect(result).toMatchObject({ id: minimal.name, provider: "cloud-run", status: "ready", url: "https://api.example" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(new URL(String(url)).searchParams.get("serviceId")).toBe(minimal.name);
    expect(JSON.parse(String(init?.body)).template.containers[0]).toMatchObject({
      image,
      ports: [{ containerPort: 8080, name: "http1" }],
      env: [
        { name: "MODE", value: "test" },
        { name: "TOKEN", valueSource: { secretKeyRef: token } }
      ]
    });
    expect(parseCloudRunServiceDeployConfig(minimal)).toEqual(minimal);
    expect(cloudRunServiceDeployConfigSchema.required).toEqual(["name", "image"]);
  });

  it.each([
    [{ name: "projects/other/services/target" }, /service ID/],
    [{ name: "a".repeat(50) }, /service ID/],
    [{ image: "https://registry.example/image" }, /image reference/],
    [{ image: "registry.example/image@sha256:1234" }, /image reference/],
    [{ image: "registry.example/image:tag\n" }, /image reference/],
    [{ port: 1.1 }, /port must be an integer/],
    [{ port: null }, /port must be an integer/],
    [{ ingress: { port: 8080 } }, /unsupported field/],
    [{ env: { PORT: "malicious-fixture" } }, /valid variable names/],
    [{ env: { TOKEN: "plaintext" }, secretEnv: { TOKEN: token } }, /both env and secretEnv/],
    [{ secretEnv: { TOKEN: { ...token, version: "0" } } }, /explicit version/],
    [{ secretEnv: { TOKEN: { ...token, value: "literal" } } }, /explicit version/]
  ])("rejects %j before any request", (patch, error) => {
    const { capsule, fetch } = fixture();
    expect(() => deploy(capsule, { ...minimal, ...patch })).toThrow(error);
    expect(fetch).not.toHaveBeenCalled();
  });
});
