import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerHttp2Session } from "node:http2";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx");
const sourcePathMap = fileURLToPath(new URL("../../../tsconfig.typecheck.json", import.meta.url));

// The fixture uses short strings and one-byte protobuf tags.
function bytesField(number: number, value: string | Buffer): Buffer {
  const bytes = Buffer.from(value);
  expect(bytes.length).toBeLessThan(128);
  return Buffer.concat([Buffer.from([(number << 3) | 2, bytes.length]), bytes]);
}

function grpcFrame(...fields: Buffer[]): Buffer {
  const payload = Buffer.concat(fields);
  const header = Buffer.alloc(5);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

it("runs Modal JSON and legacy argv through the stock SDK, including termination observation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-modal-config-"));
  const appName = "fixture-app";
  const environment = "fixture-env";
  const image = "debian:bookworm-slim";
  const command = ["fixture-program", "two words", "", "$HOME; test", "single'quote"];
  const appId = "ap-fixture";
  const imageId = "im-fixture";
  const sandboxId = "sb-0000000000000000000001";
  const taskId = "ta-fixture";
  const token = "fixture." + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url") + ".fixture";
  const requests: string[] = [];
  const sessions = new Set<ServerHttp2Session>();
  let endpoint = "";
  let fixtureError: unknown;
  let terminated = false;
  let exitCode = 0;

  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      expect(request.method).toBe("POST");
      expect(body[0]).toBe(0);
      expect(body.readUInt32BE(1)).toBe(body.length - 5);
      const payload = body.subarray(5);
      const rpc = request.url.split("/").at(-1)!;
      requests.push(rpc);
      if (request.url.startsWith("/modal.client.ModalClient/")) {
        expect(request.headers["x-modal-token-id"]).toBe("fixture-id");
        expect(request.headers["x-modal-token-secret"]).toBe("fixture-secret");
        if (rpc !== "AuthTokenGet") expect(request.headers["x-modal-auth-token"]).toBe(token);
      } else {
        expect(request.url).toMatch(/^\/modal\.task_command_router\.TaskCommandRouter\//);
        expect(request.headers.authorization).toBe(`Bearer ${token}`);
      }
      let frame: Buffer;
      switch (rpc) {
        case "AuthTokenGet":
          frame = grpcFrame(bytesField(1, token));
          break;
        case "AppGetOrCreate":
          expect(payload).toEqual(Buffer.concat([bytesField(1, appName), bytesField(2, environment), Buffer.from([24, 1])]));
          frame = grpcFrame(bytesField(1, appId));
          break;
        case "ImageGetOrCreate":
          expect(payload.includes(bytesField(4, appId))).toBe(true);
          expect(payload.includes(Buffer.from(`FROM ${image}`))).toBe(true);
          frame = grpcFrame(bytesField(1, imageId), bytesField(2, Buffer.from([8, 1])));
          break;
        case "SandboxCreate":
          expect(payload.includes(bytesField(1, appId))).toBe(true);
          expect(payload.includes(bytesField(3, imageId))).toBe(true);
          terminated = false;
          frame = grpcFrame(bytesField(1, sandboxId));
          break;
        case "SandboxGetTaskId":
          expect(payload).toEqual(bytesField(1, sandboxId));
          frame = grpcFrame(bytesField(1, taskId));
          break;
        case "TaskGetCommandRouterAccess":
          expect(payload).toEqual(bytesField(1, taskId));
          frame = grpcFrame(bytesField(1, token), bytesField(2, endpoint.replace("http:", "https:")));
          break;
        case "TaskExecStart": {
          const startOfExecId = bytesField(1, taskId).length;
          expect(payload[startOfExecId]).toBe(18);
          const startOfArgv = startOfExecId + 2 + payload[startOfExecId + 1]!;
          const expectedArgv = Buffer.concat(command.map((argument) => bytesField(3, argument)));
          expect(payload.subarray(startOfArgv, startOfArgv + expectedArgv.length)).toEqual(expectedArgv);
          expect(payload[startOfArgv + expectedArgv.length]).toBe(32);
          frame = grpcFrame();
          break;
        }
        case "TaskExecStdioRead":
          frame = grpcFrame(bytesField(1, payload.subarray(-2).equals(Buffer.from([32, 1])) ? "fixture stderr\n" : "fixture stdout\n"));
          break;
        case "TaskExecWait":
          frame = grpcFrame(Buffer.from([8, exitCode]));
          break;
        case "SandboxTerminate":
          expect(payload).toEqual(bytesField(1, sandboxId));
          expect(terminated).toBe(false);
          terminated = true;
          frame = grpcFrame();
          break;
        case "SandboxWait":
          expect(payload).toEqual(bytesField(1, sandboxId));
          expect(terminated).toBe(true);
          frame = grpcFrame(bytesField(1, Buffer.from([8, 3])));
          break;
        default:
          throw new Error(`Unexpected Modal fixture RPC: ${rpc}`);
      }
      response.setHeader("content-type", "application/grpc");
      response.addTrailers({ "grpc-status": "0" });
      response.end(frame);
    } catch (error) {
      fixtureError ??= error;
      response.setHeader("content-type", "application/grpc");
      response.addTrailers({ "grpc-status": "3" });
      response.end();
    }
  });
  server.on("session", (session) => {
    sessions.add(session);
    session.once("close", () => sessions.delete(session));
  });

  async function run(args: string[]) {
    const packedCli = process.env.CAPSULE_TEST_CLI_BIN;
    const child = spawn(process.execPath, [...(packedCli ? [packedCli] : ["--import", tsx, entry]), ...args], {
      cwd: dir,
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: sourcePathMap,
        CAPSULE_STATE_DIR: join(dir, "state"),
        MODAL_CONFIG_PATH: join(dir, "empty-modal.toml"),
        MODAL_SERVER_URL: endpoint,
        MODAL_ENVIRONMENT: environment,
        MODAL_LOGLEVEL: "error",
        MODAL_TOKEN_ID: "fixture-id",
        MODAL_TOKEN_SECRET: "fixture-secret",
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
    const [status] = await once(child, "close");
    if (fixtureError) throw fixtureError;
    return { status, stdout, stderr };
  }

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No Modal fixture port");
    endpoint = `http://127.0.0.1:${address.port}`;
    const schema = await run(["sandbox", "schema", "--adapter", "modal", "--json"]);
    expect(schema).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(schema.stdout)).toMatchObject({
      title: "Modal one-shot sandbox config",
      additionalProperties: false,
      required: ["image", "command"]
    });
    const shared = ["sandbox", "--adapter", "modal", "--app-name", appName, "--json"];
    const fileArgs = [...shared, "--config-file", "sandbox.json"];
    const file = join(dir, "sandbox.json");
    for (const config of [
      { image, command, appName },
      { image, command: [] },
      { image: "", command }
    ]) {
      await writeFile(file, JSON.stringify(config));
      const result = await run(fileArgs);
      expect(result).toMatchObject({ status: 2, stdout: "" });
      expect(result.stderr).toContain("invalid_config");
    }
    await writeFile(file, JSON.stringify({ image, command }));
    for (const arg of [
      ["--image", image],
      ["--", "echo"]
    ]) {
      expect(await run([...fileArgs, ...arg])).toMatchObject({ status: 2, stdout: "" });
    }
    expect(await run(["sandbox", "--adapter", "modal", "--app-name", " ", "--config-file", "sandbox.json", "--json"])).toMatchObject({ status: 2, stdout: "" });
    expect(requests).toEqual([]);

    for (const code of [0, 7]) {
      exitCode = code;
      for (const args of [fileArgs, [...shared, "--image", image, "--", ...command]]) {
        const result = await run(args);
        expect(result).toMatchObject({ status: code, stderr: "" });
        expect(JSON.parse(result.stdout)).toMatchObject({
          job: { adapter: "modal", image, command, exitCode: code, stdout: "fixture stdout\n", stderr: "fixture stderr\n" },
          outcome: "ran"
        });
        const observed = requests.splice(0);
        expect(observed.slice(0, 7)).toEqual([
          "AuthTokenGet",
          "AppGetOrCreate",
          "ImageGetOrCreate",
          "SandboxCreate",
          "SandboxGetTaskId",
          "TaskGetCommandRouterAccess",
          "TaskExecStart"
        ]);
        expect(observed.slice(7, -3).sort()).toEqual(["TaskExecStdioRead", "TaskExecStdioRead", "TaskExecWait"]);
        expect(observed.slice(-3)).toEqual(["SandboxTerminate", "SandboxWait", "SandboxWait"]);
      }
    }
  } finally {
    for (const session of sessions) session.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
