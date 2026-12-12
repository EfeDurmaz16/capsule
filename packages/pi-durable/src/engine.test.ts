import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runDocker } from "@capsule-sdk/docker";
import { engineIdentity } from "./engine.js";

vi.mock("@capsule-sdk/docker", () => ({ runDocker: vi.fn() }));
let dir: string;
const cli = vi.mocked(runDocker);
const ok = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });
const server = createServer();
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-id-"));
  vi.stubEnv("DOCKER_CONFIG", dir);
  for (const key of ["HOST", "TLS", "TLS_VERIFY", "CERT_PATH", "API_VERSION", "CUSTOM_HEADERS"]) vi.stubEnv("DOCKER_" + key, undefined);
  const path = join(dir, "engine.sock");
  cli.mockImplementation(async (args) => ok(args[0] === "context" ? "unix://" + path + "\n" : "cli"));
  server.listen(path);
  await once(server, "listening");
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  server.removeAllListeners("request");
  cli.mockReset();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});
it("observes engine changes without caching a context or a socket", async () => {
  let count = 0;
  server.on("request", (req, res) => {
    expect(req.url).toBe("/v1.44/info");
    expect(req.method).toBe("GET");
    res.end(JSON.stringify({ ID: "engine-" + ++count }));
  });
  expect((await engineIdentity()).stdout).toBe("engine-1");
  expect((await engineIdentity()).stdout).toBe("engine-2");
  expect(cli).toHaveBeenCalledTimes(2);
});
it.each([
  [200, "{}"],
  [200, '{"ID":"x y"}'],
  [200, "invalid"],
  [403, '{"ID":"wrong"}'],
  [200, "overflow"]
] as const)("rejects %i %s without retrying", async (code, body) => {
  server.on("request", (_, res) => res.writeHead(code).end(body === "overflow" ? "x".repeat(1048577) : body));
  await expect(engineIdentity()).rejects.toThrow("identity");
  expect(cli).toHaveBeenCalledOnce();
});
it("keeps nonlocal, unusual and custom configurations on the CLI", async () => {
  for (const endpoint of ["ssh://host", "unix:///var/run/test.sock \n", ""]) {
    cli.mockResolvedValueOnce(ok(endpoint));
    expect((await engineIdentity()).stdout).toBe("cli");
  }
  await writeFile(join(dir, "config.json"), '{"HttpHeaders":{"test":"test"}}');
  expect((await engineIdentity()).stdout).toBe("cli");
  expect(cli.mock.calls.at(-1)?.[0]).toEqual(["info", "--format", "{{.ID}}"]);
});
it("delegates version negotiation to the CLI", async () => {
  server.on("request", (_, res) => res.writeHead(400).end('{"message":"client version 1.44 is too old"}'));
  expect((await engineIdentity()).stdout).toBe("cli");
});
it("bounds a stalled response", async () => {
  server.on("request", (_, res) => res.write("partial"));
  await expect(engineIdentity(100)).rejects.toThrow("identity");
});
