import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { packagedDaemon } from "@earendil-works/pi-env";
import { Sandbox } from "e2b";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cloudBackend, createE2BTransport, destroyCloud } from "./cloud.js";

vi.mock("e2b", async (load) => ({
  ...(await load<typeof import("e2b")>()),
  Sandbox: { create: vi.fn(), kill: vi.fn(), connect: vi.fn(), list: vi.fn(), getInfo: vi.fn() }
}));

let dir: string;
const key = "a".repeat(64);
const image = "template12345678";
const sandboxId = "sandbox123";
const owner = "b".repeat(64);
function options() {
  return { key, image, sandboxStatePath: join(dir, "intent") };
}
function info() {
  return {
    sandboxId,
    metadata: { capsuleOwner: owner, capsuleKey: key },
    templateId: image,
    state: "running",
    cpuCount: 2,
    memoryMB: 2048,
    network: { allowPublicTraffic: false },
    allowInternetAccess: false
  };
}
const probe = vi.fn<(request: Request) => Promise<Response>>();
beforeEach(async () => {
  vi.stubGlobal("fetch", probe);
  probe.mockImplementation(async () => Response.json({ code: 404 }, { status: 404 }));
  dir = await mkdtemp(join(tmpdir(), "pi-cloud-"));
  vi.stubEnv("E2B_API_KEY", "unit-test");
  for (const name of ["E2B_ACCESS_TOKEN", "E2B_DEBUG", "E2B_DOMAIN", "E2B_API_URL", "E2B_SANDBOX_URL"]) vi.stubEnv(name, undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it("rejects aliases, missing credentials and local overrides before provisioning", async () => {
  await expect(cloudBackend({ ...options(), image: "base" })).rejects.toThrow("template ID");
  await expect(cloudBackend({ ...options(), apiKey: " " })).rejects.toThrow("E2B_API_KEY");
  vi.stubEnv("E2B_ACCESS_TOKEN", "unrelated-user-token");
  await expect(cloudBackend({ ...options(), apiKey: "explicit" })).rejects.toThrow("overrides");
  vi.stubEnv("E2B_ACCESS_TOKEN", undefined);
  vi.stubEnv("E2B_DEBUG", "true");
  await expect(cloudBackend(options())).rejects.toThrow("overrides");
  vi.stubEnv("E2B_API_KEY", "");
  await expect(cloudBackend(options())).rejects.toThrow("E2B_API_KEY");
  expect(Sandbox.create).not.toHaveBeenCalled();
});

it("persists intent before create, refuses duplicate recovery and redacts SDK errors", async () => {
  vi.mocked(Sandbox.create).mockRejectedValue(new Error("private upstream detail"));
  await expect(cloudBackend(options())).rejects.toThrow(/^E2B .*Do not replay\.$/);
  const capsuleOwner = await readFile(options().sandboxStatePath, "utf8");
  expect(Sandbox.create).toHaveBeenCalledWith(
    image,
    expect.objectContaining({
      apiKey: "unit-test",
      secure: true,
      allowInternetAccess: false,
      timeoutMs: 300000,
      metadata: { capsuleOwner, capsuleKey: key },
      network: { allowPublicTraffic: false },
      lifecycle: { onTimeout: "kill" }
    })
  );
  vi.mocked(Sandbox.list).mockReturnValue({ nextItems: async () => [info(), info()] } as unknown as ReturnType<typeof Sandbox.list>);
  await expect(cloudBackend(options())).rejects.toThrow("Outcome unknown");
  expect(Sandbox.create).toHaveBeenCalledOnce();
  expect(Sandbox.connect).not.toHaveBeenCalled();
});

it.each([
  { templateId: "other" },
  { sandboxId: "other" },
  { metadata: {} },
  { cpuCount: 3 },
  { memoryMB: 4096 },
  { network: {} },
  { allowInternetAccess: true },
  { state: "paused" },
  { volumeMounts: [{}] }
])("rejects changed ownership or resource policy before connecting (%j)", async (override) => {
  await writeFile(options().sandboxStatePath, owner);
  vi.mocked(Sandbox.getInfo).mockResolvedValue({ ...info(), ...override } as unknown as Awaited<ReturnType<typeof Sandbox.getInfo>>);
  await expect(cloudBackend({ ...options(), existingId: sandboxId })).rejects.toThrow("ownership");
  expect(Sandbox.create).not.toHaveBeenCalled();
  expect(Sandbox.connect).not.toHaveBeenCalled();
});

it("kills newly provisioned sandboxes outside policy", async () => {
  const kill = vi.fn(async () => {});
  vi.mocked(Sandbox.create).mockResolvedValue({ sandboxId, kill, getInfo: async () => ({ ...info(), cpuCount: 8 }) } as unknown as Sandbox);
  await expect(cloudBackend(options())).rejects.toThrow("Outcome unknown");
  expect(kill).toHaveBeenCalledOnce();
});

// Real Linux x64 daemon and relay, local Docker in place of the provider's API.
it.runIf(process.env.PI_E2B_LOOPBACK === "1")(
  "preserves binary frames over fragmented UTF-8 SDK callbacks",
  async () => {
    const daemon = packagedDaemon({ platform: "linux", arch: "x64" });
    let upload = "";
    let proc: ReturnType<typeof spawn>;
    const kill = vi.fn(async () => {});
    const setTimeout = vi.fn(async () => {});
    vi.mocked(Sandbox.create).mockResolvedValue({
      sandboxId,
      kill,
      setTimeout,
      getInfo: async () => ({ ...info(), metadata: { capsuleKey: key, capsuleOwner: await readFile(options().sandboxStatePath, "utf8") } }),
      files: {
        write: async (path: string, blob: Blob) => {
          expect(Buffer.from(await blob.arrayBuffer()).equals(await readFile(daemon))).toBe(true);
          upload = path;
        }
      },
      commands: {
        run: async (cmd: string, opts: { onStdout: (chunk: string) => void }) => {
          proc = spawn(
            "docker",
            [
              "run",
              "--rm",
              "--platform",
              "linux/amd64",
              "--network",
              "none",
              "--read-only",
              "--user",
              "1000:1000",
              "--tmpfs",
              "/tmp:mode=1777",
              "--tmpfs",
              "/workspace:mode=1777",
              "-w",
              "/workspace",
              "-i",
              "-v",
              daemon + ":/daemon:ro",
              "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016",
              "sh",
              "-ec",
              "cp /daemon " + upload + "; " + cmd
            ],
            { stdio: ["pipe", "pipe", "inherit"] }
          );
          proc.stdout!.on("data", (chunk: Buffer) => {
            opts.onStdout(chunk.subarray(0, 3).toString());
            opts.onStdout(chunk.subarray(3).toString());
          });
          const done = new Promise((resolve) => proc.once("close", resolve));
          return { pid: 1, wait: () => done, disconnect: async () => proc.kill() };
        },
        sendStdin: async (_: number, data: Uint8Array) => proc.stdin!.write(data),
        closeStdin: async () => proc.stdin!.end()
      }
    } as unknown as Sandbox);
    const handle = await cloudBackend(options());
    try {
      const data = randomBytes(200000);
      expect(await handle.env.writeFile("binary", data, ctx)).toEqual({ ok: true, value: undefined });
      const read = await handle.env.readBinaryFile("binary", ctx);
      expect(read.ok && data.equals(read.value)).toBe(true);
      expect(await handle.env.exec("test -s binary", undefined, ctx)).toMatchObject({ ok: true, value: { exitCode: 0 } });
    } finally {
      await handle.close();
      await handle.destroy();
      await handle.close();
    }
    expect(kill).toHaveBeenCalledOnce();
    expect(setTimeout).toHaveBeenCalledExactlyOnceWith(120000);
  },
  30000
);

it("observes an unresolved create for cleanup and never provisions a replacement", async () => {
  await expect(destroyCloud(options())).rejects.toThrow("unconfirmed");
  expect(Sandbox.list).not.toHaveBeenCalled();
  await writeFile(options().sandboxStatePath, owner);
  vi.mocked(Sandbox.list).mockReturnValue({ nextItems: async () => [info()] } as unknown as ReturnType<typeof Sandbox.list>);
  vi.mocked(Sandbox.getInfo).mockResolvedValue({ ...info(), metadata: {} } as unknown as Awaited<ReturnType<typeof Sandbox.getInfo>>);
  await expect(destroyCloud(options())).rejects.toThrow("unconfirmed");
  expect(Sandbox.kill).not.toHaveBeenCalled();
  vi.mocked(Sandbox.getInfo).mockResolvedValue(info() as unknown as Awaited<ReturnType<typeof Sandbox.getInfo>>);
  vi.mocked(Sandbox.kill).mockResolvedValue(true);
  await destroyCloud(options());
  expect(Sandbox.kill).toHaveBeenCalledExactlyOnceWith(sandboxId, { apiKey: "unit-test" });
  expect(probe).toHaveBeenCalledOnce();
  await expect(readFile(options().sandboxStatePath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(Sandbox.connect).not.toHaveBeenCalled();
  expect(Sandbox.create).not.toHaveBeenCalled();
});

it("keeps explicit keys scoped to the client across provisioning, recovery and cleanup", async () => {
  const apiKey = "scoped-client";
  const opts = { ...options(), apiKey };
  vi.mocked(Sandbox.create).mockRejectedValue(new Error(apiKey));
  await expect(cloudBackend(opts)).rejects.toThrow(/^E2B .*Do not replay\.$/);
  expect(Sandbox.create).toHaveBeenCalledWith(image, expect.objectContaining({ apiKey }));
  expect(await readFile(opts.sandboxStatePath, "utf8")).toMatch(/^[a-f0-9]{64}$/);
  await writeFile(opts.sandboxStatePath, owner);
  vi.mocked(Sandbox.list).mockReturnValue({ nextItems: async () => [info()] } as unknown as ReturnType<typeof Sandbox.list>);
  vi.mocked(Sandbox.getInfo).mockResolvedValue(info() as unknown as Awaited<ReturnType<typeof Sandbox.getInfo>>);
  vi.mocked(Sandbox.connect).mockRejectedValue(new Error(apiKey));
  await expect(cloudBackend(opts)).rejects.toThrow(/^E2B .*Do not replay\.$/);
  expect(Sandbox.list).toHaveBeenCalledWith(expect.objectContaining({ apiKey }));
  expect(Sandbox.getInfo).toHaveBeenCalledWith(sandboxId, { apiKey });
  expect(Sandbox.connect).toHaveBeenCalledWith(sandboxId, expect.objectContaining({ apiKey }));
  vi.mocked(Sandbox.kill).mockResolvedValue(true);
  probe.mockResolvedValueOnce(Response.json({ state: "running" }));
  await destroyCloud(opts);
  expect(Sandbox.kill).toHaveBeenCalledExactlyOnceWith(sandboxId, { apiKey });
  expect(probe).toHaveBeenCalledTimes(2);
  for (const [request] of probe.mock.calls) {
    expect(request.url).toBe("https://api.e2b.app/sandboxes/" + sandboxId);
    expect(request.headers.get("X-API-KEY")).toBe(apiKey);
    expect(request.headers.has("Authorization")).toBe(false);
    expect(request.redirect).toBe("error");
  }
});

it.each([
  [401, 404],
  [404, 503],
  [500, 404],
  [0, 0]
])("retains intent after inconclusive deletion (HTTP %i, code %i)", async (status, code) => {
  await writeFile(options().sandboxStatePath, owner);
  vi.mocked(Sandbox.getInfo).mockResolvedValue(info() as unknown as Awaited<ReturnType<typeof Sandbox.getInfo>>);
  vi.mocked(Sandbox.kill).mockResolvedValue(true);
  if (status) probe.mockResolvedValueOnce(Response.json({ code }, { status }));
  else probe.mockRejectedValueOnce(new Error("private upstream detail"));
  await expect(destroyCloud({ ...options(), existingId: sandboxId })).rejects.toThrow(/^E2B cleanup unconfirmed\. Check sandbox expiry\.$/);
  expect(Sandbox.kill).toHaveBeenCalledOnce();
  expect(await readFile(options().sandboxStatePath, "utf8")).toBe(owner);
});

it("retains the intent if rollback cannot confirm deletion", async () => {
  const kill = vi.fn(async () => {});
  vi.mocked(Sandbox.create).mockResolvedValue({ sandboxId, kill, getInfo: async () => ({ ...info(), cpuCount: 8 }) } as unknown as Sandbox);
  probe.mockRejectedValueOnce(new Error("private upstream detail"));
  await expect(cloudBackend(options())).rejects.toThrow("cleanup unconfirmed");
  expect(kill).toHaveBeenCalledOnce();
  expect(await readFile(options().sandboxStatePath, "utf8")).toMatch(/^[a-f0-9]{64}$/);
});

async function stdinFixture() {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const send = vi.fn(async (_pid: number, _data: Uint8Array) => {});
  const close = vi.fn(async () => finish());
  const box = {
    files: { write: vi.fn() },
    commands: {
      run: async () => ({ pid: 42, wait: () => done }),
      sendStdin: send,
      closeStdin: close
    }
  } as unknown as Sandbox;
  const end = vi.fn();
  const stream = await createE2BTransport(box, "test", { data: vi.fn(), log: vi.fn(), end }, new AbortController().signal);
  return { stream, send, close, end };
}

it("coalesces queued Pi frames in order across the 64 KiB boundary", async () => {
  const { stream, send, end } = await stdinFixture();
  const parts = [Buffer.alloc(4, 1), Buffer.alloc(65535, 2), Buffer.alloc(65536, 3), Buffer.alloc(3, 4)];
  for (const part of parts) stream.write(part);
  stream.write(Buffer.alloc(0));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const sent = send.mock.calls.map(([, data]) => data);
  expect(sent.map((data) => data.length)).toEqual([65536, 65536, 6]);
  expect(Buffer.concat(sent).equals(Buffer.concat(parts))).toBe(true);
  await stream.close();
  expect(end).not.toHaveBeenCalled();
});

it("combines new frames behind a single in-flight stdin request", async () => {
  const { stream, send } = await stdinFixture();
  let release!: () => void;
  send.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      })
  );
  stream.write(Buffer.from("a"));
  await Promise.resolve();
  stream.write(Buffer.from("b"));
  stream.write(Buffer.from("c"));
  await Promise.resolve();
  expect(send).toHaveBeenCalledOnce();
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  stream.write(Buffer.from("d"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(send.mock.calls.map(([, bytes]) => Buffer.from(bytes).toString())).toEqual(["a", "bc", "d"]);
  await stream.close();
});

it("drops queued writes after an ambiguous failure without retry or private SDK diagnostics", async () => {
  const { stream, send, end } = await stdinFixture();
  send.mockRejectedValueOnce(new Error("private upstream detail"));
  stream.write(Buffer.alloc(65537));
  await new Promise<void>((resolve) => setImmediate(resolve));
  stream.write(Buffer.from("later"));
  await stream.close();
  expect(send).toHaveBeenCalledOnce();
  expect(end).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^E2B .*Do not replay\.$/));
});

it("waits for the in-flight chunk on close and discards the remaining bytes", async () => {
  const { stream, send, close } = await stdinFixture();
  let release!: () => void;
  send.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      })
  );
  stream.write(Buffer.alloc(65537));
  await Promise.resolve();
  const closing = stream.close();
  await Promise.resolve();
  expect(close).not.toHaveBeenCalled();
  release();
  await closing;
  expect(send).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});
