import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const exec = promisify(execFile);
const source = fileURLToPath(new URL("./index.ts", import.meta.url));
const sourcePathMap = fileURLToPath(new URL("../../../tsconfig.typecheck.json", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx");
const packedCli = process.env.CAPSULE_TEST_CLI_BIN;

test("a clean CLI consumer discovers and deploys both profiles against loopback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-cli-service-profile-"));
  const requests: { path?: string; method?: string; body?: unknown }[] = [];
  const cloudService = { name: "projects/demo/locations/us-central1/services/api", uri: "https://api.example" };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    requests.push({ path: request.url, method: request.method, body: body ? JSON.parse(body) : undefined });
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify(
        request.method === "PUT"
          ? { name: "api", properties: { provisioningState: "Succeeded", runningStatus: "Running" } }
          : request.method === "POST"
            ? { name: "operations/service", done: true, response: cloudService }
            : cloudService
      )
    );
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback address.");
    const preload = join(dir, "loopback.mjs");
    await writeFile(
      preload,
      `
const fetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input);
  if (url.hostname !== "run.googleapis.com" && url.hostname !== "management.azure.com") throw new Error("Unexpected provider hostname.");
  return fetch("http://127.0.0.1:${address.port}" + url.pathname + url.search, init);
};
`
    );
    const invoke = (args: string[], auth: Record<string, string> = {}) =>
      exec(process.execPath, ["--import", preload, ...(packedCli ? [packedCli] : ["--import", tsx, source]), ...args], {
        cwd: dir,
        env: { PATH: process.env.PATH, TSX_TSCONFIG_PATH: sourcePathMap, ...auth },
        timeout: 10_000
      });
    await writeFile(join(dir, "capsule.config.json"), "{invalid");
    const cloudRun = await invoke(["service", "schema", "--adapter", "cloud-run", "--json"]);
    const azure = await invoke(["service", "schema", "--adapter", "azure-container-apps", "--json"]);
    const qualified = await invoke(["service", "schema", "--adapter", "gcp.cloud-run", "--json"]);
    expect(qualified).toEqual(cloudRun);
    expect(cloudRun.stderr).toBe("");
    expect(JSON.parse(cloudRun.stdout)).toMatchObject({ type: "object", required: ["name", "image"], properties: { secretEnv: { type: "object" } } });
    expect(JSON.parse(azure.stdout)).toMatchObject({
      type: "object",
      required: ["name", "image"],
      properties: { ingress: { required: ["port", "visibility"] } }
    });
    await expect(invoke(["service", "schema", "--adapter", "kubernetes", "--json"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("Supported adapters")
    });
    expect(requests).toEqual([]);
    await expect(invoke(["service", "schema", "--adapter", "gcp.cloudrun", "--json"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("Supported adapters")
    });
    await rm(join(dir, "capsule.config.json"));

    const image = "docker.io/library/nginx:1.28";
    await writeFile(
      join(dir, "cloud-run.json"),
      JSON.stringify({ name: "api", image, port: 8080, secretEnv: { TOKEN: { secret: "api-token", version: "2" } } })
    );
    await writeFile(join(dir, "azure.json"), JSON.stringify({ name: "api", image, ingress: { port: 80, visibility: "internal" } }));
    const cloudArgs = [
      "service",
      "deploy",
      "--config-file",
      "cloud-run.json",
      "--adapter",
      "cloud-run",
      "--project-id",
      "demo",
      "--location",
      "us-central1",
      "--json"
    ];
    await expect(invoke([...cloudArgs, "--port", "8080"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--config-file cannot be combined")
    });
    await expect(invoke(["service", "deploy", "--config-file", "azure.json", "--adapter", "cloud-run", "--json"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("invalid_config")
    });
    await writeFile(join(dir, "bad.json"), '{"name":some-synthetic-secret}');
    await expect(invoke(["service", "deploy", "--config-file", "bad.json", "--adapter", "cloud-run", "--json"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.not.stringContaining("some-synthetic-secret")
    });
    expect(requests).toEqual([]);

    const qualifiedArgs = cloudArgs.map((value) => (value === "cloud-run" ? "gcp.cloud-run" : value));
    const missingFileArgs = qualifiedArgs.map((value) => (value === "cloud-run.json" ? "missing.json" : value));
    const cloudAuth = { GOOGLE_OAUTH_ACCESS_TOKEN: "fixture-token" };
    await expect(invoke([...missingFileArgs, "--subscription-id", "unexpected"], cloudAuth)).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--subscription-id is not used by cloud-run")
    });
    const unknownArgs = missingFileArgs.map((value) => (value === "gcp.cloud-run" ? "gcp.cloudrun" : value));
    await expect(invoke(unknownArgs, cloudAuth)).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("Supported adapters") });
    await writeFile(join(dir, "approval-policy.json"), JSON.stringify({ approvals: { required: true } }));
    for (const args of [cloudArgs, qualifiedArgs]) {
      await expect(invoke([...args, "--policy-file", "approval-policy.json"], cloudAuth)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("policy_denied")
      });
    }
    expect(requests).toEqual([]);

    const { receipt: canonicalReceipt, ...canonical } = JSON.parse((await invoke(cloudArgs, cloudAuth)).stdout);
    const { receipt: qualifiedReceipt, ...qualifiedResult } = JSON.parse((await invoke(qualifiedArgs, cloudAuth)).stdout);
    expect(canonical).toMatchObject({ status: "ready", name: "api", provider: "cloud-run" });
    expect(qualifiedResult).toEqual(canonical);
    expect(canonicalReceipt).toMatchObject({ adapter: "cloud-run" });
    expect(qualifiedReceipt).toMatchObject({ adapter: "cloud-run" });
    expect(requests.slice(2)).toEqual(requests.slice(0, 2));
    const azureArgs = ["service", "deploy", "--config-file", "azure.json", "--adapter", "azure-container-apps", "--json"];
    const azureAuth = {
      AZURE_ACCESS_TOKEN: "fixture-token",
      AZURE_SUBSCRIPTION_ID: "00000000-0000-0000-0000-000000000001",
      AZURE_RESOURCE_GROUP: "rg",
      AZURE_LOCATION: "eastus",
      AZURE_CONTAINERAPPS_ENVIRONMENT_ID:
        "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg/providers/Microsoft.App/managedEnvironments/env"
    };
    await expect(invoke([...azureArgs, "--project-id", "other-project"], azureAuth)).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--project-id is not used by azure-container-apps")
    });
    const ambientConfig = join(dir, "capsule.config.json");
    await writeFile(ambientConfig, '{"adapter":"azure-container-apps"}');
    await expect(invoke(["service", "deploy", "--config-file", "azure.json", "--json"], azureAuth)).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("Select a deploy configuration adapter")
    });
    await rm(ambientConfig);
    expect(requests).toHaveLength(4);
    expect(JSON.parse((await invoke(azureArgs, azureAuth)).stdout)).toMatchObject({ status: "ready", name: "api" });
    expect([requests[0], requests[1], requests[4]]).toMatchObject([
      {
        method: "POST",
        path: "/v2/projects/demo/locations/us-central1/services?serviceId=api",
        body: { template: { containers: [{ image, env: [{ name: "TOKEN", valueSource: { secretKeyRef: { secret: "api-token", version: "2" } } }] }] } }
      },
      { method: "GET", path: "/v2/projects/demo/locations/us-central1/services/api" },
      {
        method: "PUT",
        path: expect.stringContaining("/containerApps/api?api-version="),
        body: { properties: { configuration: { ingress: { targetPort: 80, external: false, transport: "http" } } } }
      }
    ]);
  } finally {
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
