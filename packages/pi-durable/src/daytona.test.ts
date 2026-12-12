import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaytonaNotFoundError, type CreateSandboxFromImageParams } from "@daytona/sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { daytonaBackend, destroyDaytona } from "./daytona.js";
import { ProvisioningRolledBack } from "./state.js";

const api = vi.hoisted(() => ({ create: vi.fn(), get: vi.fn(), [Symbol.asyncDispose]: vi.fn(async () => {}) }));
vi.mock("@daytona/sdk", async (load) => ({
  ...(await load<typeof import("@daytona/sdk")>()),
  Daytona: class {
    constructor() {
      return api;
    }
  }
}));

let dir: string;
const image = "node:22-bookworm@sha256:" + "a".repeat(64);
const apiKey = "host-only-synthetic-value";
const id = "sandbox-1";
const options = () => ({ image, apiKey, key: "b".repeat(64), sandboxStatePath: join(dir, "intent") });
const refreshData = vi.fn(async () => {});
const remove = vi.fn(async () => {});
const upload = vi.fn(async () => {});
const kill = vi.fn(async () => {});

// Exercise Pi's real Connection startup with a split marker and a binary RESULT.
async function createPty({ onData }: { onData(data: Uint8Array): void }) {
  return {
    kill,
    disconnect: async () => {},
    wait: () => new Promise<void>(() => {}),
    async sendInput(data: string | Uint8Array) {
      if (typeof data === "string") {
        expect(data).not.toContain(apiKey);
        const token = data.trim().split(" ").at(-1);
        onData(Buffer.from("shell echo\r\nPI-"));
        onData(Buffer.from("ENV " + token + "\n"));
      } else {
        const body = Buffer.from('{"protocol":1,"os":"linux","arch":"x86_64"}');
        const header = Buffer.alloc(13);
        header.writeUInt32BE(body.length + 9);
        header[4] = 2;
        header.set(data.slice(5, 9), 5);
        header.writeUInt32BE(body.length, 9);
        onData(Buffer.concat([header, body]));
      }
    }
  };
}

function provision(override: Record<string, unknown> = {}) {
  api.create.mockImplementation(async (params: CreateSandboxFromImageParams) => {
    const start = Date.now();
    const box = {
      ...params,
      env: {},
      refreshData,
      id,
      gpu: 0,
      ...params.resources,
      buildInfo: { dockerfileContent: typeof params.image === "string" ? "" : params.image.dockerfile },
      state: "started",
      autoDeleteInterval: 0,
      createdAt: new Date(start).toISOString(),
      autoDestroyAt: new Date(start + 300000).toISOString(),
      fs: { uploadFile: upload },
      process: { createPty },
      delete: remove,
      ...override
    };
    api.get.mockResolvedValue(box);
    return { id };
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-daytona-"));
  provision();
  remove.mockImplementation(async () => {
    refreshData.mockRejectedValue(new DaytonaNotFoundError("missing", 404));
  });
});

afterEach(async () => {
  vi.resetAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it("requires injected credentials and a pinned image", async () => {
  await expect(daytonaBackend({ ...options(), image: "node:22" })).rejects.toThrow("digest");
  await expect(daytonaBackend({ ...options(), apiKey: "" })).rejects.toThrow("Outcome unknown");
  expect(api.create).not.toHaveBeenCalled();
});

it("rejects ambient SDK tracing before create", async () => {
  vi.stubEnv("DAYTONA_OTEL_ENABLED", "true");
  try {
    await expect(daytonaBackend(options())).rejects.toThrow("tracing");
    expect(api.create).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("saves intent before an ambiguous create and never retries the write", async () => {
  api.create.mockRejectedValue(new Error(apiKey));
  api.get.mockRejectedValue(new Error(apiKey));
  await expect(daytonaBackend(options())).rejects.toThrow(/^Daytona .*Do not replay\.$/);
  const owner = await readFile(options().sandboxStatePath, "utf8");
  await expect(daytonaBackend(options())).rejects.toThrow("Outcome unknown");
  expect(api.get).toHaveBeenCalledWith("pi-" + owner.slice(0, 40));
  expect(api.create).toHaveBeenCalledOnce();
});

it("opens only a private, limited sandbox and reattaches by verified ID", async () => {
  const first = await daytonaBackend(options());
  expect(first.sandboxId).toBe(id);
  const [params] = api.create.mock.calls[0];
  expect(params).toMatchObject({
    user: "node",
    public: false,
    networkBlockAll: true,
    ephemeral: true,
    ttlMinutes: 5,
    autoStopInterval: 3,
    resources: { cpu: 1, memory: 1, disk: 3 }
  });
  expect(JSON.stringify(params)).not.toContain(apiKey);
  expect(JSON.stringify(params.image)).toContain("USER node");
  expect(JSON.stringify(params.image)).toContain("WORKDIR /workspace");
  await first.close();
  expect(kill).toHaveBeenCalledOnce();
  const resumed = await daytonaBackend({ ...options(), existingId: id });
  expect(api.create).toHaveBeenCalledOnce();
  await resumed.destroy();
  expect(remove).toHaveBeenCalledWith(30, true);
  expect(api.get).toHaveBeenLastCalledWith(id);
  expect(refreshData).toHaveBeenCalledOnce();
  await expect(readFile(options().sandboxStatePath)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([{ id: "other" }, { name: "other" }, { labels: {} }])("never deletes a foreign sandbox (%j)", async (changes) => {
  provision(changes);
  await expect(daytonaBackend(options())).rejects.toThrow("cleanup unconfirmed");
  await expect(destroyDaytona({ ...options(), existingId: id })).rejects.toThrow("cleanup unconfirmed");
  expect(upload).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it.each([
  { public: true },
  { env: { unrelated: "value" } },
  { networkBlockAll: false },
  { networkAllowList: "0.0.0.0/0" },
  { volumes: [{}] },
  { cpu: 2 },
  { autoDestroyAt: undefined },
  { autoDeleteInterval: -1 },
  { buildInfo: {} },
  { user: "root" }
])("rolls back owned sandboxes outside policy (%j)", async (changes) => {
  provision(changes);
  await expect(daytonaBackend(options())).rejects.toBeInstanceOf(ProvisioningRolledBack);
  expect(upload).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledOnce();
});

it("keeps intent if absence after deletion cannot be confirmed", async () => {
  remove.mockImplementation(async () => {});
  const backend = await daytonaBackend(options());
  await expect(backend.destroy()).rejects.toThrow("cleanup unconfirmed");
  expect(await readFile(options().sandboxStatePath, "utf8")).toHaveLength(64);
});
