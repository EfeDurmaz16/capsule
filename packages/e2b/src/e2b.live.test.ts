import manifest from "../package.json" with { type: "json" };
import { describe, expect, it } from "vitest";
import { Capsule, MemoryReceiptStore } from "@capsule-sdk/core";
import { liveResourceMetadata, liveTest, providerLiveTestGate } from "@capsule-sdk/test-utils";
import { e2b } from "./e2b-adapter.js";

const e2bLiveGate = providerLiveTestGate("e2b");

describe("e2b live adapter", () => {
  liveTest(it, "creates a sandbox, executes commands, handles files, and destroys the sandbox", e2bLiveGate, async () => {
    const store = new MemoryReceiptStore();
    const capsule = new Capsule({
      adapter: e2b({ apiKey: process.env.E2B_API_KEY }),
      policy: {
        limits: { timeoutMs: 30_000 },
        network: { mode: "none" }
      },
      receipts: true,
      receiptStore: store
    });

    const liveResource = liveResourceMetadata({ provider: "e2b", resource: "sandbox" });
    const sandbox = await capsule.sandbox.create({
      name: liveResource.name,
      cwd: "/tmp",
      timeoutMs: 30_000,
      labels: liveResource.labels
    });

    const testDir = `/tmp/${liveResource.name}`;
    const testFile = `${testDir}/message.txt`;

    try {
      const execResult = await sandbox.exec({ command: ["sh", "-lc", `mkdir -p ${testDir} && printf capsule-live`] });
      expect(execResult.exitCode).toBe(0);
      expect(execResult.stdout).toBe("capsule-live");

      const failed = await sandbox.exec({ command: ["sh", "-c", "printf before-exit; printf failure >&2; exit 7"] });
      expect(failed).toMatchObject({ exitCode: 7, stdout: "before-exit", stderr: "failure" });

      // A nonzero command exit leaves the sandbox available for subsequent file operations.
      await sandbox.writeFile(testFile, "hello from capsule");

      const file = await sandbox.readFile(testFile);
      expect(new TextDecoder().decode(file)).toBe("hello from capsule");

      const entries = await sandbox.listFiles(testDir);
      expect(entries).toContainEqual(expect.objectContaining({ name: "message.txt", type: "file" }));
    } finally {
      await sandbox.destroy();
    }

    const versions = { runtimeVersion: process.version, adapterVersion: manifest.version };
    const fileMetadata = { path: testFile, byteLength: Buffer.byteLength("hello from capsule") };
    expect(store.receipts).toMatchObject([
      { type: "sandbox.create", metadata: versions },
      { type: "sandbox.exec", exitCode: 0, metadata: versions },
      { type: "sandbox.exec", exitCode: 7, metadata: versions },
      { type: "sandbox.file.write", metadata: fileMetadata },
      { type: "sandbox.file.read", metadata: fileMetadata },
      { type: "sandbox.file.list", metadata: { path: testDir, entryCount: 1 } },
      { type: "sandbox.destroy", metadata: versions }
    ]);
  });
});
