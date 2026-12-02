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

test("Fly machine config matches legacy requests and receipts and rejects unsupported input before effect", async () => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-fly-machine-profile-"));
  const requests: unknown[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    requests.push({ method: request.method, path: request.url, authorization: request.headers.authorization, body: JSON.parse(body) });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ id: "machine-fixture", state: "started", region: "ams" }));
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
  if (url.origin !== "https://api.machines.dev") throw new Error("Unexpected provider origin.");
  return fetch("http://127.0.0.1:${address.port}" + url.pathname + url.search, { ...init, redirect: "error" });
};
`
    );
    const invoke = (args: string[], token?: string) =>
      exec(process.execPath, ["--import", preload, ...(packedCli ? [packedCli] : ["--disable-warning=DEP0205", "--import", tsx, source]), ...args, "--json"], {
        cwd: dir,
        env: { PATH: process.env.PATH, TSX_TSCONFIG_PATH: sourcePathMap, ...(token ? { FLY_API_TOKEN: token, FLY_APP_NAME: "fallback-app" } : {}) },
        timeout: 10_000
      });
    const machine = ["machine", "--adapter", "fly"];
    const fileArgs = [...machine, "create", "--config-file", "machine.json"];
    const config = { name: "fixture-machine", image: "registry.example.test/fixture:v1" };
    const configPath = join(dir, "machine.json");
    const projectConfig = join(dir, "capsule.config.json");
    const token = "fixture-token";
    await writeFile(projectConfig, "{invalid");
    const schema = JSON.parse((await invoke([...machine, "schema"])).stdout);
    expect(schema).toMatchObject({ additionalProperties: false, required: ["name", "image"] });
    expect(Object.keys(schema.properties)).toEqual(["name", "image"]);
    await rm(projectConfig);

    for (const args of [
      ["machine", "--config-file", "machine.json"],
      ["machine", "--adapter", "docker", "--config-file", "machine.json"],
      [...machine, "schema", "--config-file", "machine.json"],
      [...fileArgs, "--name", "extra"],
      [...fileArgs, "--image", "extra"],
      [...fileArgs, "--image-id", "extra"],
      [...fileArgs, "--region", " "]
    ]) {
      await expect(invoke(args, token)).rejects.toMatchObject({ code: 2 });
    }
    for (const content of [
      "{invalid",
      JSON.stringify({ ...config, token: "fixture-hidden-value" }),
      JSON.stringify({ ...config, name: " " }),
      JSON.stringify({ ...config, image: "bad\0image" })
    ]) {
      await writeFile(configPath, content);
      const invocation = invoke(fileArgs);
      await expect(invocation).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining('"reason":"invalid_config"')
      });
      await expect(invocation).rejects.toMatchObject({ stderr: expect.not.stringContaining("fixture-hidden-value") });
    }

    await writeFile(configPath, JSON.stringify(config));
    await writeFile(join(dir, "policy.json"), JSON.stringify({ approvals: { required: true, reason: "fixture-fly-denial" } }));
    await expect(invoke([...fileArgs, "--policy-file", "policy.json"], token)).rejects.toMatchObject({
      stderr: expect.stringContaining("fixture-fly-denial")
    });
    expect(requests).toEqual([]);

    const target = ["--app-name", "fixture-app", "--region", "ams", "--receipt-file", "receipts.jsonl"];
    const legacy = [...machine, "--name", config.name, "--image", config.image];
    for (const args of [fileArgs, legacy]) {
      const result = await invoke([...args, ...target], token);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({ id: "machine-fixture", name: config.name, provider: "fly", status: "running" });
    }
    const expected = {
      method: "POST",
      path: "/v1/apps/fixture-app/machines",
      authorization: "Bearer fixture-token",
      body: { name: config.name, region: "ams", config: { image: config.image, guest: { cpu_kind: "shared" } } }
    };
    const implicitCreate = await invoke([...machine, "--config-file", "machine.json"], token);
    expect(JSON.parse(implicitCreate.stdout)).toMatchObject({ id: "machine-fixture", status: "running" });
    expect(requests).toEqual([
      expected,
      expected,
      { ...expected, path: "/v1/apps/fallback-app/machines", body: { name: config.name, config: expected.body.config } }
    ]);
    const receipts = (await readFile(join(dir, "receipts.jsonl"), "utf8")).trim().split("\n");
    expect(receipts).toHaveLength(2);
    for (const receipt of receipts) expect(JSON.parse(receipt)).toMatchObject({ type: "machine.create" });
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
