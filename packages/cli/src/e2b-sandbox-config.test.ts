import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx");
const sourcePathMap = fileURLToPath(new URL("../../../tsconfig.typecheck.json", import.meta.url));

function envelope(value: object, flags = 0): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(5);
  header.writeUInt8(flags);
  header.writeUInt32BE(body.byteLength, 1);
  return Buffer.concat([header, body]);
}

async function body(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function capsule(dir: string, args: string[], endpoint: string, apiKey = "fixture-key"): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const packedCli = process.env.CAPSULE_TEST_CLI_BIN;
    const child = spawn(process.execPath, [...(packedCli ? [packedCli] : ["--import", tsx, entry]), ...args], {
      cwd: dir,
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: sourcePathMap,
        CAPSULE_STATE_DIR: join(dir, "state"),
        E2B_API_KEY: apiKey,
        E2B_ACCESS_TOKEN: "",
        E2B_API_URL: endpoint,
        E2B_SANDBOX_URL: endpoint,
        E2B_DEBUG: "false"
      },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (data: string) => (stdout += data));
    child.stderr.setEncoding("utf8").on("data", (data: string) => (stderr += data));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

it("runs strict E2B config through the SDK and destroys after both exit outcomes", async () => {
  // The frozen workspace SDK uses v1. Packed consumers can resolve a newer SDK within the existing range.
  const useV2Create = process.env.CAPSULE_TEST_E2B_CREATE_V2 === "1";
  const createPath = useV2Create ? "/v2/sandboxes" : "/sandboxes";
  const requests: { method?: string; path?: string; body: unknown }[] = [];
  let exitCode = 0;
  const server = createServer(async (request, response) => {
    const raw = await body(request);
    const { method, url: path } = request;
    if (path === "/process.Process/Start" && method === "POST") {
      requests.push({ method, path, body: JSON.parse(raw.subarray(5).toString()) });
      response.writeHead(200, { "content-type": "application/connect+json" });
      response.end(
        Buffer.concat([
          envelope({ event: { start: { pid: 1 } } }),
          envelope({ event: { data: { stdout: Buffer.from("fixture output\n").toString("base64") } } }),
          envelope({ event: { end: { exitCode, exited: true } } }),
          envelope({}, 2)
        ])
      );
      return;
    }
    requests.push({ method, path, body: raw.length ? JSON.parse(raw.toString()) : undefined });
    if (method === "POST" && path === createPath) {
      response.writeHead(201, { "content-type": "application/json" });
      response.end(JSON.stringify({ sandboxID: "fixture-id", clientID: "fixture-client", envdVersion: "1.0.0", envdAccessToken: "fixture-envd-token" }));
      return;
    }
    response.writeHead(method === "DELETE" && path === "/sandboxes/fixture-id" ? 204 : 404).end();
  });
  const dir = await mkdtemp(join(tmpdir(), "capsule-e2b-config-"));
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No fixture port");
    const endpoint = `http://127.0.0.1:${address.port}`;

    await writeFile(join(dir, "capsule.config.json"), "{invalid");
    const schema = await capsule(dir, ["sandbox", "schema", "--adapter", "e2b", "--json"], endpoint, "");
    expect(schema).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(schema.stdout)).toMatchObject({
      additionalProperties: false,
      required: ["template", "command"],
      properties: { timeoutMs: { type: "integer", minimum: 1, maximum: 2_147_483_647_000 } }
    });
    await rm(join(dir, "capsule.config.json"));
    await writeFile(join(dir, "policy.json"), JSON.stringify({ network: { mode: "none" } }));
    const configFile = join(dir, "sandbox.json");
    const command = ["fixture-program", "two words", "", "$HOME", "single'quote"];
    const config = { template: "team/template:v1", command, timeoutMs: 1_501 };
    const args = ["sandbox", "--adapter", "e2b", "--config-file", "sandbox.json", "--policy-file", "policy.json", "--json"];
    await writeFile(configFile, JSON.stringify({ ...config, secure: false }));
    const invalid = await capsule(dir, args, endpoint);
    expect(invalid).toMatchObject({ status: 2, stdout: "" });
    expect(invalid.stderr).toContain("invalid_config");
    expect(requests).toEqual([]);

    await writeFile(configFile, JSON.stringify(config));
    for (const code of [0, 7]) {
      exitCode = code;
      const result = await capsule(dir, args, endpoint);
      expect(result).toMatchObject({ status: code, stderr: "" });
      expect(JSON.parse(result.stdout)).toMatchObject({
        job: { adapter: "e2b", image: config.template, command, exitCode: code, stdout: "fixture output\n" },
        outcome: "ran"
      });
      expect(requests.splice(0)).toEqual([
        {
          method: "POST",
          path: createPath,
          body: expect.objectContaining({
            templateID: config.template,
            timeout: 2,
            allow_internet_access: false,
            ...(useV2Create ? {} : { secure: true })
          })
        },
        {
          method: "POST",
          path: "/process.Process/Start",
          body: expect.objectContaining({
            process: expect.objectContaining({ cmd: "/bin/bash", args: ["-l", "-c", "'fixture-program' 'two words' '' '$HOME' 'single'\\''quote'"] })
          })
        },
        { method: "DELETE", path: "/sandboxes/fixture-id", body: undefined }
      ]);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
