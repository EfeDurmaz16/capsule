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

test("Cloudflare edge config preserves the flag-based Worker upload and rejects invalid inputs before fetching", async () => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-cloudflare-edge-profile-"));
  const requests: unknown[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const form = await new Response(new Uint8Array(Buffer.concat(chunks)), { headers: { "content-type": request.headers["content-type"] ?? "" } }).formData();
    const metadata = JSON.parse(String(form.get("metadata")));
    const module = form.get(metadata.main_module);
    requests.push({
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
      parts: [...form.keys()],
      metadata,
      module: module instanceof File ? { name: module.name, type: module.type, source: await module.text() } : module
    });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ success: true, result: { id: "fixture-worker" } }));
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
  if (url.origin !== "https://api.cloudflare.com") throw new Error("Unexpected provider origin.");
  return fetch("http://127.0.0.1:${address.port}" + url.pathname + url.search, { ...init, redirect: "error" });
};
`
    );
    const invoke = (args: string[], credentials = {}) =>
      exec(process.execPath, ["--import", preload, ...(packedCli ? [packedCli] : ["--disable-warning=DEP0205", "--import", tsx, source]), ...args, "--json"], {
        cwd: dir,
        env: { PATH: process.env.PATH, TSX_TSCONFIG_PATH: sourcePathMap, ...credentials },
        timeout: 10_000
      });
    const edge = ["edge", "--adapter", "cloudflare"];
    const fileArgs = [...edge, "--config-file", "configs/worker.json"];
    const config = { name: "fixture-worker", source: { path: "./worker.mjs", entrypoint: "index.mjs" } };
    const credentials = { CLOUDFLARE_API_TOKEN: "fixture-token", CLOUDFLARE_ACCOUNT_ID: "fixture/account" };
    const file = join(dir, "configs", "worker.json");
    const data = "export default { fetch: () => new Response('✓') };\n";
    await mkdir(join(dir, "configs"));
    await writeFile(join(dir, "worker.mjs"), data);
    await writeFile(join(dir, "capsule.config.json"), "{invalid");
    const schema = JSON.parse((await invoke([...edge, "schema"])).stdout);
    expect(schema).toMatchObject({
      title: "Cloudflare edge deploy config",
      additionalProperties: false,
      required: ["name", "source"],
      properties: { source: { additionalProperties: false, required: ["path"] } }
    });
    expect(Object.keys(schema.properties.source.properties)).toEqual(["path", "entrypoint"]);
    await rm(join(dir, "capsule.config.json"));

    for (const extra of [
      ["worker.mjs"],
      ["--name", "extra"],
      ["--entrypoint", "extra.js"],
      ["--route", "example/*"],
      ["--project-name", "extra"],
      ["--target", "preview"]
    ]) {
      await expect(invoke([...fileArgs, ...extra], credentials)).rejects.toMatchObject({ code: 2 });
    }
    for (const content of [
      "{invalid",
      JSON.stringify({ ...config, apiToken: "fixture-hidden-value" }),
      JSON.stringify({ ...config, routes: ["example/*"] }),
      JSON.stringify({ ...config, source: { ...config.source, entrypoint: null } })
    ]) {
      await writeFile(file, content);
      const rejected = invoke(fileArgs);
      await expect(rejected).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining('"reason":"invalid_config"')
      });
      await expect(rejected).rejects.toMatchObject({ stderr: expect.not.stringContaining("fixture-hidden-value") });
    }

    await writeFile(file, JSON.stringify(config));
    await writeFile(join(dir, "policy.json"), JSON.stringify({ approvals: { required: true, reason: "fixture-worker-denial" } }));
    await expect(invoke([...fileArgs, "--policy-file", "policy.json"], credentials)).rejects.toMatchObject({
      stderr: expect.stringContaining("fixture-worker-denial")
    });
    expect(requests).toEqual([]);

    const legacy = [...edge, config.source.path, "--name", config.name, "--entrypoint", config.source.entrypoint];
    for (const args of [fileArgs, legacy]) {
      const result = await invoke(args, credentials);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({ id: "fixture-worker", provider: "cloudflare", status: "ready" });
    }

    const expected = {
      method: "PUT",
      path: "/client/v4/accounts/fixture%2Faccount/workers/scripts/fixture-worker",
      authorization: "Bearer fixture-token",
      parts: ["metadata", "index.mjs"],
      metadata: { main_module: "index.mjs", bindings: [] },
      module: { name: "index.mjs", type: "application/javascript+module", source: data }
    };
    expect(requests.splice(0)).toEqual([expected, expected]);

    await writeFile(file, JSON.stringify({ name: config.name, source: { path: config.source.path } }));
    await invoke([...fileArgs, "--receipt-file", "receipts.jsonl"], credentials);
    const receipt = JSON.parse((await readFile(join(dir, "receipts.jsonl"), "utf8")).trim());
    expect(receipt).toMatchObject({ type: "edge.deploy", resource: { id: "fixture-worker" } });
    expect(requests).toEqual([
      {
        ...expected,
        parts: ["metadata", "worker.mjs"],
        metadata: { ...expected.metadata, main_module: "worker.mjs" },
        module: { ...expected.module, name: "worker.mjs" }
      }
    ]);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 45_000);
