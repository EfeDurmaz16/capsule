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

test("a clean CLI consumer discovers and deploys the ECS config using either adapter name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-cli-ecs-profile-"));
  const region = "us-east-1";
  const taskDefinition = "arn:aws:ecs:us-east-1:000000000000:task-definition/example:4";
  const requests: unknown[] = [];
  let requestCount = 0;
  const server = createServer(async (request, response) => {
    requestCount += 1;
    if (
      request.method !== "POST" ||
      request.url !== "/" ||
      request.headers["x-amz-target"] !== "AmazonEC2ContainerServiceV20141113.CreateService" ||
      !request.headers.authorization?.match(/^AWS4-HMAC-SHA256 Credential=CAPSULEFIXTURE\/\d{8}\/us-east-1\/ecs\/aws4_request,/)
    ) {
      response.writeHead(403).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const input = JSON.parse(body) as { serviceName: string; desiredCount: number; taskDefinition: string };
    requests.push(input);
    response.writeHead(200, { "content-type": "application/x-amz-json-1.1" });
    response.end(
      JSON.stringify({
        service: {
          serviceArn: `arn:aws:ecs:${region}:000000000000:service/demo/${input.serviceName}`,
          serviceName: input.serviceName,
          status: "ACTIVE",
          desiredCount: input.desiredCount,
          taskDefinition: input.taskDefinition
        }
      })
    );
  });

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback address.");
    const invoke = (args: string[], credentials: Record<string, string> = {}) =>
      exec(process.execPath, [...(packedCli ? [packedCli] : ["--import", tsx, source]), ...args], {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          TSX_TSCONFIG_PATH: sourcePathMap,
          AWS_ENDPOINT_URL_ECS: `http://127.0.0.1:${address.port}`,
          AWS_EC2_METADATA_DISABLED: "true",
          ...credentials
        },
        timeout: 10_000
      });

    const canonicalSchema = await invoke(["service", "schema", "--adapter", "ecs", "--json"]);
    expect(await invoke(["service", "schema", "--adapter", "aws.ecs", "--json"])).toEqual(canonicalSchema);
    expect(canonicalSchema.stderr).toBe("");
    expect(JSON.parse(canonicalSchema.stdout)).toMatchObject({
      additionalProperties: false,
      required: ["name"],
      properties: { desiredCount: { type: "integer", minimum: 0, maximum: 2_147_483_647, default: 1 } }
    });

    const auth = { AWS_ACCESS_KEY_ID: "CAPSULEFIXTURE", AWS_SECRET_ACCESS_KEY: "local-fixture-only" };
    const configPath = join(dir, "ecs.json");
    const subnet = "subnet-00000000000000001";
    const group = "sg-00000000000000001";
    const target = ["--cluster", "demo", "--task-definition", taskDefinition, "--container-name", "api", "--region", region, "--security-group", group];
    const deploy = (adapter: string, flags: string[]) => ["service", "deploy", "--config-file", configPath, "--adapter", adapter, "--json", ...flags];
    await expect(invoke(deploy("aws.ecs", target), auth)).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("--subnet is required") });
    const targetWithSubnet = [...target, "--subnet", subnet];
    await expect(invoke(deploy("aws.ecs", [...targetWithSubnet, "--project-id", "wrong-target"]), auth)).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--project-id is not used by ecs")
    });
    for (const invalid of [{ image: "ignored-image" }, { port: 80 }, { desiredCount: -1 }, { desiredCount: 1.5 }, { desiredCount: 2_147_483_648 }]) {
      await writeFile(configPath, JSON.stringify({ name: "api", ...invalid }));
      await expect(invoke(deploy("aws.ecs", targetWithSubnet), auth)).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining("invalid_config")
      });
    }
    expect(requestCount).toBe(0);

    await writeFile(configPath, JSON.stringify({ name: "Api_1", desiredCount: 0 }));
    const canonical = JSON.parse((await invoke(deploy("ecs", targetWithSubnet), auth)).stdout);
    const qualified = JSON.parse((await invoke(deploy("aws.ecs", targetWithSubnet), auth)).stdout);
    expect(canonical).toMatchObject({ provider: "ecs", name: "Api_1", status: "deploying", receipt: { adapter: "ecs" } });
    expect(qualified).toMatchObject({
      provider: canonical.provider,
      status: canonical.status,
      name: canonical.name,
      id: canonical.id,
      receipt: { adapter: "ecs" }
    });
    const createRequest = {
      cluster: "demo",
      taskDefinition,
      serviceName: "Api_1",
      launchType: "FARGATE",
      desiredCount: 0,
      networkConfiguration: { awsvpcConfiguration: { subnets: [subnet], securityGroups: [group], assignPublicIp: "DISABLED" } }
    };
    expect(requests).toEqual([createRequest, createRequest]);
    await writeFile(configPath, JSON.stringify({ name: "default-api" }));
    await invoke(deploy("ecs", targetWithSubnet), auth);
    expect(requests[2]).toEqual({ ...createRequest, desiredCount: 1, serviceName: "default-api" });
  } finally {
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
