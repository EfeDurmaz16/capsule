import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

test("Vercel edge file mode preserves the stock deployment request and rejects invalid inputs before fetching", async () => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-vercel-edge-profile-"));
  const requests: unknown[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    requests.push({ method: request.method, path: request.url, authorization: request.headers.authorization, body: JSON.parse(body) });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ id: "dpl_fixture", url: "fixture.vercel.app", readyState: "READY" }));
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
  if (url.origin !== "https://api.vercel.com") throw new Error("Unexpected provider origin.");
  return fetch("http://127.0.0.1:${address.port}" + url.pathname + url.search, { ...init, redirect: "error" });
};
`
    );
    const invoke = (args: string[], token?: string) =>
      exec(process.execPath, ["--import", preload, ...(packedCli ? [packedCli] : ["--disable-warning=DEP0205", "--import", tsx, source]), ...args, "--json"], {
        cwd: dir,
        env: { PATH: process.env.PATH, TSX_TSCONFIG_PATH: sourcePathMap, ...(token ? { VERCEL_TOKEN: token } : {}) },
        timeout: 10_000
      });
    const edge = ["edge", "--adapter", "vercel"];
    const fileArgs = [...edge, "--config-file", "configs/edge.json"];
    const config = { name: "capsule-edge", source: { path: "./schema", entrypoint: "api/index.js" } };
    const file = join(dir, "configs", "edge.json");
    const token = "fixture-token";
    const data = "export default () => new Response('✓');\n";
    await mkdir(join(dir, "configs"));
    await writeFile(join(dir, "schema"), data);
    await writeFile(join(dir, "capsule.config.json"), "{invalid");
    const schema = JSON.parse((await invoke([...edge, "schema"])).stdout);
    expect(schema).toMatchObject({
      title: "Vercel edge deploy config",
      additionalProperties: false,
      required: ["name", "source"],
      properties: { source: { additionalProperties: false, required: ["path"] } }
    });
    expect(Object.keys(schema.properties.source.properties)).toEqual(["path", "entrypoint"]);
    await rm(join(dir, "capsule.config.json"));

    for (const args of [
      ["edge", "--adapter", "docker", "--config-file", "configs/edge.json"],
      [...fileArgs, "schema"],
      [...fileArgs, "--name", "extra"],
      [...fileArgs, "--entrypoint", "extra.js"],
      [...fileArgs, "--route", "example/*"],
      [...fileArgs, "--project-id", "extra"],
      [...fileArgs, "--target", " "]
    ]) {
      await expect(invoke(args, token)).rejects.toMatchObject({ code: 2 });
    }
    for (const content of [
      "{invalid",
      JSON.stringify({ ...config, token: "fixture-hidden-value" }),
      JSON.stringify({ ...config, source: { ...config.source, repo: "fixture-hidden-value" } }),
      JSON.stringify({ ...config, source: { ...config.source, path: "bad\0path" } }),
      JSON.stringify({ ...config, source: { ...config.source, entrypoint: null } })
    ]) {
      await writeFile(file, content);
      const result = invoke(fileArgs);
      await expect(result).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining('"reason":"invalid_config"') });
      await expect(result).rejects.toMatchObject({ stderr: expect.not.stringContaining("fixture-hidden-value") });
    }

    await writeFile(file, JSON.stringify(config));
    await writeFile(join(dir, "policy.json"), JSON.stringify({ approvals: { required: true, reason: "fixture-edge-denial" } }));
    await expect(invoke([...fileArgs, "--policy-file", "policy.json"], token)).rejects.toMatchObject({
      stderr: expect.stringContaining("fixture-edge-denial")
    });
    expect(requests).toEqual([]);

    const target = ["--project-name", "fixture-project", "--target", "preview"];
    const legacy = [...edge, "schema", "--name", config.name, "--entrypoint", config.source.entrypoint];
    for (const args of [fileArgs, legacy]) {
      const result = await invoke([...args, ...target], token);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({ id: "dpl_fixture", provider: "vercel", status: "ready" });
    }
    const expected = {
      method: "POST",
      path: "/v13/deployments",
      authorization: "Bearer fixture-token",
      body: {
        name: "capsule-edge",
        project: "fixture-project",
        target: "preview",
        files: [{ file: "api/index.js", data, encoding: "utf-8" }],
        meta: { capsule: "true" }
      }
    };
    expect(requests.splice(0)).toEqual([expected, expected]);

    await writeFile(file, JSON.stringify({ name: config.name, source: { path: config.source.path } }));
    await invoke([...fileArgs, "--receipt-file", "receipts.jsonl"], token);
    const receipt = JSON.parse((await readFile(join(dir, "receipts.jsonl"), "utf8")).trim());
    expect(receipt).toMatchObject({ type: "edge.deploy", resource: { id: "dpl_fixture" } });
    const { project: _project, ...defaultBody } = expected.body;
    expect(requests).toEqual([{ ...expected, body: { ...defaultBody, files: [{ file: "schema", data, encoding: "utf-8" }] } }]);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 45_000);
