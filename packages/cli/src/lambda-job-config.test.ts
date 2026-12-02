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
import { parse } from "./index.js";
import { parseLambdaJobConfig } from "./lambda-job-config.js";

const exec = promisify(execFile);
const source = fileURLToPath(new URL("./index.ts", import.meta.url));
const sourcePathMap = fileURLToPath(new URL("../../../tsconfig.typecheck.json", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx");
const packedCli = process.env.CAPSULE_TEST_CLI_BIN;

test("Lambda file mode rejects mixed workload or unrelated target flags", () => {
  const run = ["job", "run", "--adapter", "aws.lambda", "--config-file", "invoke.json"];
  const target = [...run, "--function-name", "handler"];
  for (const [args, error] of [
    [run, "--function-name is required"],
    [[...run, "--function-name", " "], "--function-name must have a nonempty value"],
    [[...target, "--region", ""], "--region must have a nonempty value"],
    [[...target, "--image", "other"], "cannot be combined with --image"],
    [[...target, "--name", "other"], "cannot be combined with --name"],
    [[...target, "--namespace", "other"], "cannot be combined with --namespace"],
    [[...target, "--", "echo"], "cannot be combined with a command after --"],
    [["job", "status", ...target.slice(2)], "--config-file requires job run"]
  ] as const) {
    expect(() => parse([...args])).toThrow(error);
  }
});

test("Lambda invocation file accepts only the legacy image and command payload fields", () => {
  const image = "payload image";
  expect(parseLambdaJobConfig({ image })).toEqual({ image });
  for (const value of [
    null,
    [],
    {},
    { image: " " },
    { image: "test\0" },
    { image, command: [] },
    { image, command: [""] },
    { image, command: ["test", 1] },
    { image, command: ["test", "bad\0"] },
    ...["name", "functionName", "qualifier", "region", "invocationType", "env", "timeoutMs"].map((key) => ({ image, [key]: "override" }))
  ]) {
    expect(() => parseLambdaJobConfig(value)).toThrow();
  }
});

test("Lambda file mode reaches the existing function through the signed SDK invoke path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-cli-lambda-job-"));
  const calls: {
    method?: string;
    path?: string;
    authorization?: string;
    invocationType?: string | string[];
    logType?: string | string[];
    body: unknown;
  }[] = [];
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += String(chunk);
    calls.push({
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
      invocationType: request.headers["x-amz-invocation-type"],
      logType: request.headers["x-amz-log-type"],
      body: text ? JSON.parse(text) : undefined
    });
    if (request.url?.includes("missing")) {
      response.writeHead(404, { "content-type": "application/json", "x-amzn-errortype": "ResourceNotFoundException" });
      response.end(JSON.stringify({ message: "fixture function missing" }));
    } else {
      const headers: Record<string, string> = { "content-type": "application/json", "x-amz-executed-version": "17" };
      if (request.url?.includes("fail")) headers["x-amz-function-error"] = "Unhandled";
      response.writeHead(200, headers);
      response.end('{"message":"fixture response"}');
    }
  });

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback address.");
    const invoke = (args: string[]) =>
      exec(process.execPath, [...(packedCli ? [packedCli] : ["--import", tsx, source]), ...args], {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          TSX_TSCONFIG_PATH: sourcePathMap,
          CAPSULE_STATE_DIR: join(dir, "state"),
          AWS_CONFIG_FILE: join(dir, "aws-config"),
          AWS_SHARED_CREDENTIALS_FILE: join(dir, "aws-credentials"),
          AWS_EC2_METADATA_DISABLED: "true",
          AWS_ACCESS_KEY_ID: "AKIDCAPSULEFIXTURE",
          AWS_SECRET_ACCESS_KEY: "capsule-fixture-secret",
          AWS_REGION: "us-east-1",
          AWS_ENDPOINT_URL_LAMBDA: `http://127.0.0.1:${address.port}`
        },
        timeout: 10_000
      });

    const project = join(dir, "capsule.config.json");
    await writeFile(project, "{invalid");
    const discovery = await invoke(["job", "schema", "--adapter", "aws.lambda", "--json"]);
    expect(discovery.stderr).toBe("");
    expect(JSON.parse(discovery.stdout)).toMatchObject({
      additionalProperties: false,
      required: ["image"],
      properties: { command: { minItems: 1 } }
    });
    await rm(project);

    const config = join(dir, "invoke.json");
    const run = ["job", "run", "--adapter", "aws.lambda", "--config-file", config, "--json"];
    const arn = "arn:aws:lambda:us-west-2:123456789012:function:handler:17";
    const target = [...run, "--function-name", arn, "--region", "us-west-2"];
    const image = "adapter-payload-image";
    await writeFile(config, JSON.stringify({ image, functionName: "decoy" }));
    await expect(invoke(target)).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("invalid_config") });
    expect(calls).toEqual([]);

    const command = ["node", "two words", "", "$(HOSTNAME)"];
    await writeFile(config, JSON.stringify({ image, command }));
    const succeeded = JSON.parse((await invoke(target)).stdout);
    expect(succeeded).toMatchObject({ id: arn, provider: "lambda", status: "succeeded", result: { exitCode: 0 } });
    expect(succeeded.receipt.metadata).toMatchObject({ functionName: arn, executedVersion: "17" });

    await writeFile(config, JSON.stringify({ image }));
    const failed = JSON.parse((await invoke([...run, "--function-name", "handler:fail"])).stdout);
    expect(failed).toMatchObject({ id: "handler:fail", status: "failed", result: { exitCode: 1, stderr: "Unhandled" } });
    await expect(invoke([...run, "--function-name", "missing"])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/"reason":"provider_rejected".*fixture function missing/)
    });

    const legacy = JSON.parse(
      (await invoke(["job", "run", "--adapter", "lambda", "--name", "legacy:alias", "--image", image, "--json", "--", ...command])).stdout
    );
    expect(legacy).toMatchObject({ id: "legacy:alias", status: "succeeded" });

    expect(calls).toHaveLength(4);
    for (const [index, name, region, args] of [
      [0, arn, "us-west-2", command],
      [1, "handler:fail", "us-east-1", undefined],
      [2, "missing", "us-east-1", undefined],
      [3, "legacy:alias", "us-east-1", command]
    ] as const) {
      const call = calls[index]!;
      expect(decodeURIComponent(call.path ?? "")).toBe(`/2015-03-31/functions/${name}/invocations`);
      expect(call).toMatchObject({
        method: "POST",
        authorization: expect.stringMatching(
          new RegExp(`^AWS4-HMAC-SHA256 Credential=AKIDCAPSULEFIXTURE/\\d{8}/${region}/lambda/aws4_request,.*Signature=[0-9a-f]{64}$`)
        ),
        invocationType: "RequestResponse",
        logType: "Tail",
        body: { capsule: true, image, ...(args && { command: args }) }
      });
      if (!args) expect(call.body).not.toHaveProperty("command");
    }
  } finally {
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 35_000);
