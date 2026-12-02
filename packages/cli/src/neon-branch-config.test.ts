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
import { parseNeonBranchCreateConfig } from "./neon-branch-config.js";

const exec = promisify(execFile);
const source = fileURLToPath(new URL("./index.ts", import.meta.url));
const sourcePathMap = fileURLToPath(new URL("../../../tsconfig.typecheck.json", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx");
const packedCli = process.env.CAPSULE_TEST_CLI_BIN;
const config = { project: "fixture-project", name: "feature/one preview", parent: "br-parent" };

test("validates branch names by code point and rejects fields outside the profile", () => {
  expect(parseNeonBranchCreateConfig({ ...config, name: "😀".repeat(256) }).name).toBe("😀".repeat(256));
  for (const value of [
    { ...config, name: " ".repeat(4) },
    { ...config, name: "😀".repeat(257) },
    { ...config, name: "part\0branch" },
    { ...config, parent: null },
    { ...config, project: "" },
    { ...config, ttlMs: 1 },
    { ...config, apiKey: "fixture-key" },
    ["project", "name"]
  ]) {
    expect(() => parseNeonBranchCreateConfig(value)).toThrow();
  }
});

test("Neon file mode uses the existing branch API and redacts connection URIs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-neon-profile-"));
  const requests: { method?: string; path?: string; authorization?: string; body?: unknown }[] = [];
  const uri = "postgresql://fixture-role:fixture-password@local/fixture";
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    requests.push({ method: request.method, path: request.url, authorization: request.headers.authorization, body: body ? JSON.parse(body) : undefined });
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify(
        request.method === "POST" ? { branch: { id: "br-created", name: config.name, parent_id: config.parent, current_state: "ready" } } : { uri }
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
  if (url.origin !== "https://console.neon.tech") throw new Error("Unexpected provider origin.");
  return fetch("http://127.0.0.1:${address.port}" + url.pathname + url.search, init);
};
`
    );
    const invoke = (args: string[], auth: Record<string, string> = {}) =>
      exec(process.execPath, ["--import", preload, ...(packedCli ? [packedCli] : ["--disable-warning=DEP0205", "--import", tsx, source]), ...args, "--json"], {
        cwd: dir,
        env: { PATH: process.env.PATH, TSX_TSCONFIG_PATH: sourcePathMap, ...auth },
        timeout: 10_000
      });
    const auth = { NEON_API_KEY: "fixture-neon-key" };
    const fileArgs = ["neon", "branch-create", "--config-file", "branch.json"];
    await writeFile(join(dir, "capsule.config.json"), "{invalid");
    const schema = JSON.parse((await invoke(["neon", "schema"])).stdout);
    expect(schema).toMatchObject({ type: "object", additionalProperties: false, required: ["project", "name"] });
    expect(Object.keys(schema.properties)).toEqual(["project", "name", "parent"]);
    await rm(join(dir, "capsule.config.json"));

    await writeFile(join(dir, "branch.json"), '{"name":fixture-untrusted-text}');
    await expect(invoke(fileArgs, auth)).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("invalid_config")
    });
    await expect(invoke([...fileArgs, "--name", "mixed"], auth)).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--config-file cannot be combined with --name")
    });
    await expect(invoke(["neon", "branch-delete", "--config-file", "branch.json", "--yes"], auth)).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--config-file requires neon branch-create")
    });
    await writeFile(join(dir, "branch.json"), JSON.stringify({ ...config, apiKey: "fixture-untrusted-text" }));
    await expect(invoke(fileArgs, auth)).rejects.toMatchObject({
      code: 2,
      stderr: expect.not.stringContaining("fixture-untrusted-text")
    });
    await writeFile(join(dir, "branch.json"), JSON.stringify(config));
    await writeFile(join(dir, "policy.json"), JSON.stringify({ approvals: { required: true, reason: "fixture-policy-denial" } }));
    await expect(invoke([...fileArgs, "--policy-file", "policy.json"], auth)).rejects.toMatchObject({
      stderr: expect.stringContaining("fixture-policy-denial")
    });
    expect(requests).toEqual([]);

    await writeFile(join(dir, "capsule.config.json"), JSON.stringify({ adapter: "mock-neon" }));
    const mock = await invoke(fileArgs);
    expect(JSON.parse(mock.stdout)).toMatchObject({ id: expect.stringMatching(/^neon_branch_/), name: config.name });
    expect(requests).toEqual([]);

    const target = ["--adapter", "neon", "--database", "fixture-db", "--role", "fixture-role"];
    for (const args of [fileArgs, ["neon", "branch-create", "--project", config.project, "--name", config.name, "--parent", config.parent]]) {
      const result = await invoke([...args, ...target], auth);
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toContain("fixture-password");
      expect(JSON.parse(result.stdout)).toMatchObject({
        id: "br-created",
        name: config.name,
        connectionString: "[REDACTED]",
        status: "ready"
      });
      expect(requests.splice(0)).toEqual([
        {
          method: "POST",
          path: "/api/v2/projects/fixture-project/branches",
          authorization: "Bearer fixture-neon-key",
          body: { branch: { name: config.name, parent_id: config.parent }, endpoints: [{ type: "read_write" }] }
        },
        {
          method: "GET",
          path: "/api/v2/projects/fixture-project/connection_uri?branch_id=br-created&database_name=fixture-db&role_name=fixture-role",
          authorization: "Bearer fixture-neon-key",
          body: undefined
        }
      ]);
    }

    await rm(join(dir, "capsule.config.json"));
    await writeFile(join(dir, "branch.json"), JSON.stringify({ project: config.project, name: config.name }));
    await invoke(fileArgs, auth);
    expect(requests).toEqual([
      {
        method: "POST",
        path: "/api/v2/projects/fixture-project/branches",
        authorization: "Bearer fixture-neon-key",
        body: { branch: { name: config.name }, endpoints: [{ type: "read_write" }] }
      }
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
