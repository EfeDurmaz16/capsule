import { once } from "node:events";
import { createServer } from "node:http";
import { Capsule } from "@capsule-sdk/core";
import { GoogleAuth, OAuth2Client } from "google-auth-library";
import { afterEach, expect, test, vi } from "vitest";
import { serviceBody, serviceSecretEnv } from "./cloud-run-adapter.js";
import { cloudRunServiceCreateRequest, defaultCloudRunBaseUrl } from "./cloud-run-client.js";
import { CloudRunClient, cloudRun, parseCloudRunServiceDeployConfig, type CloudRunAdapterOptions } from "./index.js";

afterEach(() => vi.restoreAllMocks());

/** Allowlisted view for provider conformance. Keep it out of the package entry point. */
function inspectStrictDeploy(config: unknown, options: CloudRunAdapterOptions) {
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
  };
}

const target = { projectId: "test-project", location: "us-central1" };
const image = "registry.example/image-sentinel";
const accessToken = "explicit-sentinel";
const adcToken = "adc-sentinel";
const secret = { secret: "projects/123456789/secrets/secret-id-sentinel", version: "alias-sentinel" };

test.each([
  { label: "explicit HTTP and native references", defaults: false },
  { label: "provider port and ADC defaults", defaults: true }
])("matches the serialized strict Cloud Run deploy for $label", async ({ defaults }) => {
  const config = defaults ? { name: "api", image } : { name: "api", image, port: 8080, env: { MODE: "inline-sentinel" }, secretEnv: { TOKEN: secret } };
  const captures: Array<{ method: string | undefined; path: string | undefined; auth: string | undefined; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    req.setEncoding("utf8");
    let text = "";
    for await (const chunk of req) text += String(chunk);
    captures.push({ method: req.method, path: req.url, auth: req.headers.authorization, body: JSON.parse(text) as unknown });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: "projects/test-project/locations/us-central1/operations/pending", done: false }));
  });
  const auth = new OAuth2Client();
  auth.setCredentials({ access_token: adcToken });
  const getClient = vi.spyOn(GoogleAuth.prototype, "getClient").mockResolvedValue(auth);
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    const localhost = `http://127.0.0.1:${address.port}`;
    const fetchToLoopback = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      return fetch(`${localhost}${url.pathname}${url.search}`, init);
    });
    const options = {
      ...target,
      waitForOperations: false,
      ...(defaults ? { fetch: fetchToLoopback } : { baseUrl: `${localhost}/v2`, accessToken })
    };

    const plan = inspectStrictDeploy(config, options);
    expect(captures).toHaveLength(0);
    expect(getClient).not.toHaveBeenCalled();
    expect(fetchToLoopback).not.toHaveBeenCalled();
    expect(plan).toEqual({
      method: "POST",
      path: "/projects/test-project/locations/us-central1/services",
      serviceId: "api",
      endpointOrigin: defaults ? "https://run.googleapis.com" : localhost,
      target,
      credentials: defaults ? "application-default" : "explicit-access-token",
      port: defaults ? undefined : 8080,
      portName: defaults ? undefined : "http1",
      ingress: "provider-default",
      environment: { inline: defaults ? 0 : 1, secretReferences: defaults ? 0 : 1 },
      provenance: {
        target: "adapter-options",
        endpoint: defaults ? "adapter-default" : "adapter-options",
        port: defaults ? "provider-default" : "operation-config"
      }
    });
    expect(JSON.stringify(plan)).not.toContain("sentinel");

    const capsule = new Capsule({ adapter: cloudRun(options) });
    await expect(capsule.service.deploy(parseCloudRunServiceDeployConfig(config))).resolves.toMatchObject({ status: "deploying" });
    expect(getClient).toHaveBeenCalledTimes(defaults ? 1 : 0);
    if (defaults) {
      expect(fetchToLoopback).toHaveBeenCalledTimes(1);
      expect(String(fetchToLoopback.mock.calls[0]?.[0])).toBe(`${plan.endpointOrigin}/v2${plan.path}?serviceId=${plan.serviceId}`);
    }
    expect(captures).toEqual([
      {
        method: plan.method,
        path: `/v2${plan.path}?serviceId=${plan.serviceId}`,
        auth: `Bearer ${defaults ? adcToken : accessToken}`,
        body: {
          template: {
            scaling: {},
            containers: [
              {
                image,
                env: defaults
                  ? []
                  : [
                      { name: "MODE", value: "inline-sentinel" },
                      { name: "TOKEN", valueSource: { secretKeyRef: secret } }
                    ],
                ...(defaults ? {} : { ports: [{ containerPort: plan.port, name: plan.portName }] })
              }
            ]
          }
        }
      }
    ]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test("keeps URL user info, base path and query out of the inspection output", () => {
  const plan = inspectStrictDeploy(
    { name: "api", image },
    { ...target, baseUrl: "https://user:credential-sentinel@example.test/path-sentinel?query-sentinel=1" }
  );
  expect(plan.endpointOrigin).toBe("https://example.test");
  expect(JSON.stringify(plan)).not.toContain("sentinel");
});
