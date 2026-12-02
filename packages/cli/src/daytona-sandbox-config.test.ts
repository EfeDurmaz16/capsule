import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx");
const sourcePathMap = fileURLToPath(new URL("../../../tsconfig.typecheck.json", import.meta.url));

it("runs Daytona config and legacy argv through the stock SDK and cleans up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-daytona-config-"));
  const requests: Array<{ method?: string; path?: string; body?: unknown }> = [];
  let endpoint = "";
  let failExec = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString();
    const { method, url: path } = request;
    requests.push({ method, path, body: raw ? JSON.parse(raw) : undefined });
    if (method === "POST" && path === "/sandbox") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: "fixture-id", state: "started", toolboxProxyUrl: `${endpoint}/toolbox` }));
      return;
    }
    if (method === "POST" && path === "/toolbox/fixture-id/process/execute") {
      response.writeHead(failExec ? 400 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(failExec ? { message: "fixture execution failed" } : { exitCode: 7, result: "fixture output\n" }));
      return;
    }
    if (method === "DELETE" && path === "/sandbox/fixture-id") {
      response.writeHead(204).end();
      return;
    }
    // SDK 0.175.0 starts a best-effort status refresh after deletion.
    response.writeHead(404, { "content-type": "application/json" }).end("{}");
  });

  function run(args: string[], apiKey = "fixture-key"): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const packedCli = process.env.CAPSULE_TEST_CLI_BIN;
      const child = spawn(process.execPath, [...(packedCli ? [packedCli] : ["--import", tsx, entry]), ...args], {
        cwd: dir,
        env: {
          ...process.env,
          TSX_TSCONFIG_PATH: sourcePathMap,
          CAPSULE_STATE_DIR: join(dir, "state"),
          DAYTONA_API_KEY: apiKey,
          DAYTONA_JWT_TOKEN: "",
          DAYTONA_API_URL: endpoint,
          DAYTONA_TARGET: "us",
          NO_PROXY: "127.0.0.1",
          no_proxy: "127.0.0.1"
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

  function takeRequests() {
    // Retain every mutation and any unexpected read. Refresh timing belongs to the SDK.
    return requests.splice(0).filter(({ method, path }) => method !== "GET" || path !== "/sandbox/fixture-id");
  }

  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No fixture port");
    endpoint = `http://127.0.0.1:${address.port}`;
    await writeFile(join(dir, "capsule.config.json"), "{invalid");
    const schema = await run(["sandbox", "schema", "--adapter", "daytona", "--json"], "");
    expect(schema).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(schema.stdout)).toMatchObject({
      title: "Daytona one-shot sandbox config",
      additionalProperties: false,
      required: ["image", "command"]
    });
    await rm(join(dir, "capsule.config.json"));
    await writeFile(join(dir, "policy.json"), JSON.stringify({ network: { mode: "none" } }));

    const configPath = join(dir, "sandbox.json");
    const command = ["fixture-program", "two words", "", "$HOME; test", "single'quote"];
    const config = { image: "node:22", command };
    const shared = ["sandbox", "--adapter", "daytona", "--policy-file", "policy.json", "--json"];
    const fileArgs = [...shared, "--config-file", "sandbox.json"];
    for (const input of [
      { ...config, apiUrl: endpoint },
      { ...config, image: "node:22\nRUN echo nope" },
      { ...config, command: [""] }
    ]) {
      await writeFile(configPath, JSON.stringify(input));
      const invalid = await run(fileArgs);
      expect(invalid).toMatchObject({ status: 2, stdout: "" });
      expect(invalid.stderr).toContain("invalid_config");
    }
    await writeFile(configPath, JSON.stringify(config));
    for (const legacy of [
      ["--image", "node:22"],
      ["--", "echo"]
    ]) {
      expect(await run([...fileArgs, ...legacy])).toMatchObject({ status: 2, stdout: "" });
    }
    expect(requests).toEqual([]);

    const lifecycle = [
      {
        method: "POST",
        path: "/sandbox",
        body: expect.objectContaining({ buildInfo: { dockerfileContent: "FROM node:22\n" }, networkBlockAll: true })
      },
      {
        method: "POST",
        path: "/toolbox/fixture-id/process/execute",
        body: expect.objectContaining({ command: "'fixture-program' 'two words' '' '$HOME; test' 'single'\\''quote'" })
      },
      { method: "DELETE", path: "/sandbox/fixture-id", body: undefined }
    ];
    for (const args of [fileArgs, [...shared, "--image", config.image, "--", ...command]]) {
      const result = await run(args);
      expect(result).toMatchObject({ status: 7, stderr: "" });
      expect(JSON.parse(result.stdout)).toMatchObject({
        job: { adapter: "daytona", image: config.image, command, exitCode: 7, stdout: "fixture output\n" },
        outcome: "ran"
      });
      expect(takeRequests()).toEqual(lifecycle);
    }
    failExec = true;
    expect(await run(fileArgs)).toMatchObject({ status: 1, stdout: "" });
    expect(takeRequests()).toEqual(lifecycle);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
