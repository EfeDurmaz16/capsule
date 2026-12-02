import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

test("EC2 machine JSON matches legacy signed requests and rejects input before an AWS request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-ec2-machine-profile-"));
  const requests: unknown[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const query = new URLSearchParams(body);
    const token = query.get("ClientToken");
    query.delete("ClientToken");
    requests.push({
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
      query: Object.fromEntries(query),
      token
    });
    response.setHeader("content-type", "text/xml");
    response.end(
      '<RunInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>fixture</requestId>' +
        "<instancesSet><item><instanceId>i-00000000000000001</instanceId><instanceState><code>16</code><name>running</name>" +
        "</instanceState></item></instancesSet></RunInstancesResponse>"
    );
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback address.");
    const invoke = (args: string[]) =>
      exec(process.execPath, [...(packedCli ? [packedCli] : ["--disable-warning=DEP0205", "--import", tsx, source]), ...args, "--json"], {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          TSX_TSCONFIG_PATH: sourcePathMap,
          AWS_ACCESS_KEY_ID: "fixture-access-key",
          AWS_SECRET_ACCESS_KEY: "fixture-secret-key",
          AWS_EC2_METADATA_DISABLED: "true",
          AWS_ENDPOINT_URL_EC2: `http://127.0.0.1:${address.port}`,
          AWS_CONFIG_FILE: join(dir, "empty-aws-config"),
          AWS_SHARED_CREDENTIALS_FILE: join(dir, "empty-aws-credentials")
        },
        timeout: 10_000
      });
    await writeFile(join(dir, "capsule.config.json"), "{invalid");
    const machine = ["machine", "--adapter", "aws.ec2"];
    const schema = JSON.parse((await invoke([...machine, "schema"])).stdout);
    expect(schema).toMatchObject({ title: "EC2 machine create config", additionalProperties: false, required: ["name", "image", "size"] });
    expect(Object.keys(schema.properties)).toEqual(["name", "image", "size"]);
    await rm(join(dir, "capsule.config.json"));

    const config = { name: "fixture-machine", image: "ami-00000000000000001", size: "t3.micro" };
    const configPath = join(dir, "machine.json");
    const fileArgs = [...machine, "create", "--config-file", "machine.json"];
    for (const content of [
      "{invalid",
      JSON.stringify({ name: config.name, image: config.image }),
      JSON.stringify({ ...config, size: " " }),
      JSON.stringify({ ...config, image: "ami\0bad" }),
      JSON.stringify({ ...config, region: "redacted-fixture" }),
      JSON.stringify({ ...config, iamInstanceProfileArn: "redacted-fixture" })
    ]) {
      await writeFile(configPath, content);
      await expect(invoke(fileArgs)).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining('"reason":"invalid_config"') });
    }
    await writeFile(configPath, JSON.stringify(config));
    for (const flags of [
      ["--name", "extra"],
      ["--image", "extra"],
      ["--image-id", "extra"],
      ["--instance-type", "extra"],
      ["--app-name", "extra"],
      ["--region", " "],
      ["--security-group", " "]
    ]) {
      await expect(invoke([...fileArgs, ...flags])).rejects.toMatchObject({ code: 2 });
    }
    await writeFile(join(dir, "policy.json"), JSON.stringify({ approvals: { required: true, reason: "fixture-ec2-denial" } }));
    await expect(invoke([...fileArgs, "--policy-file", "policy.json"])).rejects.toMatchObject({ stderr: expect.stringContaining("fixture-ec2-denial") });
    expect(requests).toEqual([]);

    const target = [
      "--region",
      "us-east-2",
      "--subnet-id",
      "subnet-fixture",
      "--security-group",
      "sg-first",
      "--security-group",
      "sg-second",
      "--receipt-file",
      "receipts.jsonl"
    ];
    const legacy = [
      "machine",
      "--adapter",
      "ec2",
      "--name",
      config.name,
      "--image",
      "ignored-by-image-id",
      "--image-id",
      config.image,
      "--instance-type",
      config.size
    ];
    const expected = {
      method: "POST",
      path: "/",
      authorization: expect.stringMatching(/^AWS4-HMAC-SHA256 Credential=fixture-access-key\/\d{8}\/us-east-2\/ec2\/aws4_request,/),
      query: {
        Action: "RunInstances",
        Version: "2016-11-15",
        ImageId: config.image,
        InstanceType: config.size,
        MinCount: "1",
        MaxCount: "1",
        SubnetId: "subnet-fixture",
        "SecurityGroupId.1": "sg-first",
        "SecurityGroupId.2": "sg-second",
        "TagSpecification.1.ResourceType": "instance",
        "TagSpecification.1.Tag.1.Key": "Name",
        "TagSpecification.1.Tag.1.Value": config.name,
        "TagSpecification.1.Tag.2.Key": "ManagedBy",
        "TagSpecification.1.Tag.2.Value": "capsule"
      },
      token: expect.any(String)
    };
    for (const args of [fileArgs, legacy]) {
      const result = await invoke([...args, ...target]);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({ id: "i-00000000000000001", name: config.name, provider: "ec2", status: "running" });
    }
    expect(requests).toEqual([expected, expected]);
    const receipts = (await readFile(join(dir, "receipts.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(receipts).toHaveLength(2);
    for (const receipt of receipts) expect(receipt).toMatchObject({ type: "machine.create", metadata: { region: "us-east-2", instanceType: config.size } });
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
