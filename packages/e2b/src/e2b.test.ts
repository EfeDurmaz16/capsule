import { createServer } from "node:http";
import manifest from "../package.json" with { type: "json" };
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AdapterExecutionError,
  Capsule,
  CleanupFailureError,
  MemoryReceiptStore,
  PolicyViolationError,
  ProviderAuthError,
  ProviderRateLimitError,
  UnknownOutcomeError,
  UnsupportedCapabilityError,
  runAdapterContract
} from "@capsule-sdk/core";
import { CommandExitError } from "e2b";
import { e2b, e2bCapabilities } from "./e2b-adapter.js";

function failingE2B(error: Error) {
  return e2b({ sandboxClass: { create: async () => Promise.reject(error) } as never });
}

class FakeE2BSandbox {
  static createdWith: unknown[] = [];
  static instance: FakeE2BSandbox = new FakeE2BSandbox();
  sandboxId = "e2b_fake_123";
  sandboxDomain = "e2b_fake_123.e2b.dev";
  killed = false;
  commandError?: Error;
  killError?: Error;
  written = new Map<string, string | ArrayBuffer | Blob | ReadableStream>();
  commands = {
    run: async (command: string, options?: { envs?: Record<string, string> }) => {
      if (this.commandError) {
        throw this.commandError;
      }
      return {
        exitCode: 0,
        stdout: command.includes("secret") ? `value=${options?.envs?.SECRET ?? ""}` : "hello from e2b\n",
        stderr: ""
      };
    }
  };
  files = {
    write: async (path: string, data: string | ArrayBuffer | Blob | ReadableStream) => {
      this.written.set(path, data);
    },
    read: async (path: string) => {
      const value = this.written.get(path);
      return new TextEncoder().encode(typeof value === "string" ? value : "bytes");
    },
    list: async (path: string) => [{ name: "index.js", path: `${path}/index.js`, type: "file", size: 24 }]
  };
  static async create(...args: unknown[]) {
    FakeE2BSandbox.createdWith = args;
    return FakeE2BSandbox.instance;
  }
  async kill() {
    if (this.killError) {
      throw this.killError;
    }
    this.killed = true;
  }
}

function resetFakeSandbox(sandbox = new FakeE2BSandbox()) {
  FakeE2BSandbox.createdWith = [];
  FakeE2BSandbox.instance = sandbox;
  return sandbox;
}

describe("e2b adapter", () => {
  beforeEach(() => {
    resetFakeSandbox();
  });

  it("runs the shared adapter contract suite and classifies provider failures", async () => {
    const rateLimited = failingE2B(Object.assign(new Error("sandbox quota exceeded"), { name: "RateLimitError", status: 429 }));
    await runAdapterContract(rateLimited, {
      failureScenarios: [
        {
          name: "E2B rate limits surface as a retryable rate-limit provider error",
          exercise: (capsule) => capsule.sandbox.create({ image: "base" }),
          expectError: (error) => {
            expect(error).toBeInstanceOf(ProviderRateLimitError);
            expect((error as AdapterExecutionError).cause).toMatchObject({ providerError: { category: "rate-limit", retryable: true, status: 429 } });
          }
        }
      ]
    });
  });

  it("classifies E2B authentication failures as auth provider errors", async () => {
    const capsule = new Capsule({ adapter: failingE2B(Object.assign(new Error("invalid api key"), { name: "AuthenticationError", status: 401 })) });

    let thrown: unknown;
    try {
      await capsule.sandbox.create({ image: "base" });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ProviderAuthError);
    expect((thrown as Error).message).toBe("invalid api key");
    expect((thrown as AdapterExecutionError).cause).toMatchObject({ providerError: { category: "auth", retryable: false, status: 401 } });
  });

  it("declares real sandbox capabilities", () => {
    expect(e2bCapabilities.sandbox?.create).toBe("native");
    expect(e2bCapabilities.sandbox?.exec).toBe("native");
    expect(e2bCapabilities.sandbox?.networkPolicy).toBe("experimental");
    expect(e2bCapabilities.job?.run).toBe("unsupported");
  });

  it("declares no capability that has no invocable Capsule surface", () => {
    expect(e2bCapabilities.sandbox?.artifacts).toBe("unsupported");
    expect(e2bCapabilities.sandbox?.streamingLogs).toBe("unsupported");
  });

  it("sends the native IPv4 allow and deny rules to the E2B control plane", async () => {
    const bodies: unknown[] = [];
    const server = createServer(async (request, response) => {
      if (request.method === "POST" && request.url === "/sandboxes") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        response.writeHead(201, { "content-type": "application/json" });
        response.end(JSON.stringify({ sandboxID: "capsule-fixture", templateID: "base", envdVersion: "0.2.0", domain: "localhost" }));
      } else if (request.method === "DELETE" && request.url === "/sandboxes/capsule-fixture") {
        response.writeHead(204).end();
      } else {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing E2B fixture address.");
      vi.stubEnv("E2B_API_URL", `http://127.0.0.1:${address.port}`);
      vi.stubEnv("E2B_DEBUG", "false");
      vi.stubEnv("E2B_ACCESS_TOKEN", "");
      const store = new MemoryReceiptStore();
      const capsule = new Capsule({
        adapter: e2b({ apiKey: "local-test-key", enforceIpv4EgressAllowlist: true }),
        policy: { network: { mode: "allowlist", allowedHosts: ["203.0.113.7", "198.51.100.4"] } },
        receipts: true,
        receiptStore: store
      });

      const sandbox = await capsule.sandbox.create({ image: "base" });
      expect(sandbox.handle.id).toBe("capsule-fixture");
      await sandbox.destroy();
      expect(bodies).toEqual([
        expect.objectContaining({
          network: { allowOut: ["203.0.113.7", "198.51.100.4"], denyOut: ["0.0.0.0/0"] }
        })
      ]);
      const createPolicy = store.receipts.find((receipt) => receipt.type === "sandbox.create")?.policy;
      expect(createPolicy?.network?.support).toBe("native");
      expect(createPolicy?.notes).toContain("E2B create requested a native IPv4 egress allowlist with default deny.");
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it.each([[], ["api.example.com"], ["2001:db8::1"], ["203.0.113.0/24"], ["203.0.113.7", "*.example.com"]].map((hosts) => ({ hosts })))(
    "rejects unsupported required destinations before invoking the SDK ($hosts)",
    async ({ hosts }) => {
      const capsule = new Capsule({
        adapter: e2b({ sandboxClass: FakeE2BSandbox, enforceIpv4EgressAllowlist: true }),
        policy: { network: { mode: "allowlist", allowedHosts: hosts } }
      });

      await expect(capsule.sandbox.create({ image: "base" })).rejects.toBeInstanceOf(PolicyViolationError);
      expect(FakeE2BSandbox.createdWith).toEqual([]);
    }
  );

  it("rejects required IPv4 egress when E2B debug mode would bypass create", async () => {
    vi.stubEnv("E2B_DEBUG", "true");
    try {
      const capsule = new Capsule({
        adapter: e2b({ sandboxClass: FakeE2BSandbox, enforceIpv4EgressAllowlist: true }),
        policy: { network: { mode: "allowlist", allowedHosts: ["203.0.113.7"] } }
      });

      await expect(capsule.sandbox.create({ image: "base" })).rejects.toThrow("E2B debug mode bypasses sandbox creation");
      expect(FakeE2BSandbox.createdWith).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("preserves the legacy best-effort allowlist path", async () => {
    const store = new MemoryReceiptStore();
    const capsule = new Capsule({
      adapter: e2b({ sandboxClass: FakeE2BSandbox }),
      policy: { network: { mode: "allowlist", allowedHosts: ["api.example.com"] } },
      receipts: true,
      receiptStore: store
    });

    const sandbox = await capsule.sandbox.create({ image: "base" });
    await sandbox.exec({ command: "true" });
    expect(FakeE2BSandbox.createdWith).toEqual(["base", { metadata: {} }]);
    await sandbox.writeFile("/workspace/input.txt", "fixture");
    await sandbox.readFile("/workspace/input.txt");
    await sandbox.listFiles("/workspace");
    expect(store.receipts.map((receipt) => [receipt.type, receipt.policy.network?.support])).toEqual([
      ["sandbox.create", "unsupported"],
      ["sandbox.exec", "unsupported"],
      ["sandbox.file.write", "experimental"],
      ["sandbox.file.read", "experimental"],
      ["sandbox.file.list", "experimental"]
    ]);
  });

  it("creates a sandbox and maps file and exec operations", async () => {
    const store = new MemoryReceiptStore();
    const capsule = new Capsule({
      adapter: e2b({ sandboxClass: FakeE2BSandbox, apiKey: "test", defaultTemplate: "base" }),
      policy: {
        network: { mode: "none" },
        limits: { timeoutMs: 1_000 }
      },
      receipts: true,
      receiptStore: store
    });

    const sandbox = await capsule.sandbox.create({ name: "test-box", cwd: "/workspace", idempotencyKey: "e2b-create-key" });
    await sandbox.writeFile("/workspace/index.js", "console.log('hi')");
    const file = await sandbox.readFile("/workspace/index.js");
    const entries = await sandbox.listFiles("/workspace");
    const result = await sandbox.exec({ command: ["node", "/workspace/index.js"] });
    await sandbox.destroy();

    expect(FakeE2BSandbox.createdWith[0]).toBe("base");
    expect(FakeE2BSandbox.createdWith[1]).toMatchObject({ allowInternetAccess: false, timeoutMs: 1_000 });
    expect(FakeE2BSandbox.createdWith[1]).toMatchObject({ metadata: { capsule_operation_scope: "sandbox_create" } });
    expect(new TextDecoder().decode(file)).toBe("console.log('hi')");
    expect(entries[0]).toMatchObject({ name: "index.js", type: "file" });
    expect(result.stdout).toBe("hello from e2b\n");
    expect(result.receipt?.provider).toBe("e2b");
    expect(store.receipts.find((receipt) => receipt.type === "sandbox.create")?.metadata).toMatchObject({
      runtimeVersion: process.version,
      adapterVersion: manifest.version
    });
    expect(result.receipt?.metadata).toMatchObject({
      runtimeVersion: process.version,
      adapterVersion: manifest.version
    });
    expect(FakeE2BSandbox.instance.killed).toBe(true);
    expect(store.receipts.map((receipt) => receipt.type)).toEqual([
      "sandbox.create",
      "sandbox.file.write",
      "sandbox.file.read",
      "sandbox.file.list",
      "sandbox.exec",
      "sandbox.destroy"
    ]);
  });

  it("redacts secret values in command output", async () => {
    const capsule = new Capsule({
      adapter: e2b({ sandboxClass: FakeE2BSandbox }),
      policy: { secrets: { allowed: ["SECRET"], redactFromLogs: true } },
      receipts: true
    });
    const sandbox = await capsule.sandbox.create({});
    const result = await sandbox.exec({ command: "echo secret", env: { SECRET: "token-value" } });
    expect(result.stdout).toBe("value=[REDACTED]");
    expect(result.receipt?.stdoutHash).toBeDefined();
  });

  it("kills allocated E2B sandboxes when create fails after provider allocation", async () => {
    const allocated = resetFakeSandbox();
    const capsule = new Capsule({
      adapter: e2b({ sandboxClass: FakeE2BSandbox }),
      receipts: true,
      receiptSigner: {
        algorithm: "test-signature",
        sign: () => {
          throw new Error("receipt signing failed");
        }
      }
    });

    let thrown: unknown;
    try {
      await capsule.sandbox.create({ name: "cleanup-after-create" });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("receipt signing failed");
    expect((thrown as { cleanup?: Record<string, unknown> }).cleanup).toMatchObject({
      action: "kill-created-sandbox",
      sandboxId: "e2b_fake_123",
      status: "killed"
    });
    expect(allocated.killed).toBe(true);
  });

  it("keeps the sandbox and reports an unknown outcome when command transport fails", async () => {
    const allocated = resetFakeSandbox();
    allocated.commandError = new Error("e2b exec failed");
    const store = new MemoryReceiptStore();
    const capsule = new Capsule({
      adapter: e2b({ sandboxClass: FakeE2BSandbox }),
      receipts: true,
      receiptStore: store
    });
    const sandbox = await capsule.sandbox.create({});

    let thrown: unknown;
    try {
      await sandbox.exec({ command: "echo never-recorded" });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(UnknownOutcomeError);
    expect((thrown as UnknownOutcomeError).retrySafe).toBe(false);
    expect((thrown as UnknownOutcomeError).operation).toBe("sandbox.exec");
    expect((thrown as UnknownOutcomeError).resource).toMatchObject({ provider: "e2b", kind: "sandbox", nativeId: "e2b_fake_123" });
    expect((thrown as Error).message).toContain("e2b exec failed");
    expect(((thrown as UnknownOutcomeError).cause as Error).message).toBe("e2b exec failed");
    expect(allocated.killed).toBe(false);
    expect(store.receipts.map((receipt) => receipt.type)).toEqual(["sandbox.create"]);
  });

  it("returns a refused exec as a typed provider error and keeps the sandbox", async () => {
    const allocated = resetFakeSandbox();
    allocated.commandError = Object.assign(new Error("unauthorized"), { status: 401 });
    const capsule = new Capsule({ adapter: e2b({ sandboxClass: FakeE2BSandbox }) });
    const sandbox = await capsule.sandbox.create({});

    await expect(sandbox.exec({ command: "echo refused" })).rejects.toBeInstanceOf(ProviderAuthError);
    expect(allocated.killed).toBe(false);
  });

  it("maps a real CommandExitError from the installed SDK to a nonzero result with output and a receipt", async () => {
    const allocated = resetFakeSandbox();
    allocated.commandError = new CommandExitError({ exitCode: 2, stdout: "out", stderr: "err", error: "exit status 2" });
    const store = new MemoryReceiptStore();
    const capsule = new Capsule({ adapter: e2b({ sandboxClass: FakeE2BSandbox }), receipts: true, receiptStore: store });
    const sandbox = await capsule.sandbox.create({});

    const result = await sandbox.exec({ command: "npm test" });

    expect(result).toMatchObject({ exitCode: 2, stdout: "out", stderr: "err" });
    expect(result.receipt).toMatchObject({ type: "sandbox.exec", exitCode: 2, metadata: expect.objectContaining({ error: "exit status 2" }) });
    expect(allocated.killed).toBe(false);
    expect(store.receipts.map((receipt) => receipt.type)).toEqual(["sandbox.create", "sandbox.exec"]);
  });
  it("GAP-04: rejects exec input before any provider call instead of dropping it", async () => {
    const allocated = resetFakeSandbox();
    let runs = 0;
    const run = allocated.commands.run;
    allocated.commands.run = async (...args) => {
      runs += 1;
      return run(...args);
    };
    const sandbox = await new Capsule({ adapter: e2b({ sandboxClass: FakeE2BSandbox }) }).sandbox.create({});

    await expect(sandbox.exec({ command: "cat", input: "hello" })).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    await expect(sandbox.exec({ command: "cat", input: "" })).rejects.toThrow("ExecSpec.input");
    expect(runs).toBe(0);
  });
  it("PERF-13: uploads exactly the bytes of a subarray view as one Blob", async () => {
    const allocated = resetFakeSandbox();
    const sandbox = await new Capsule({ adapter: e2b({ sandboxClass: FakeE2BSandbox }) }).sandbox.create({});
    const backing = new Uint8Array([9, 9, 1, 2, 3, 9]);
    const view = backing.subarray(2, 5);

    await sandbox.writeFile("/workspace/bin", view);

    const written = allocated.written.get("/workspace/bin");
    expect(written).toBeInstanceOf(Blob);
    expect([...new Uint8Array(await (written as Blob).arrayBuffer())]).toEqual([1, 2, 3]);
  });
});
