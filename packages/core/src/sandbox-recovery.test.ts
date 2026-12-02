import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { CapsuleAdapter, SandboxAdapter } from "./adapters.js";
import { Capsule } from "./capsule.js";
import { ProviderValidationError, UnknownOutcomeError } from "./errors.js";
import { MemoryReceiptStore } from "./stores.js";
import type { CreateSandboxSpec, Sandbox } from "./types.js";

const spec: CreateSandboxSpec = {
  name: "sandbox",
  image: "node@sha256:" + "a".repeat(64),
  idempotencyKey: "user-defined-run-key",
  env: { SECRET: "confidential-sandbox-value" }
};

function fixture(onTestFinished: (cleanup: () => void) => void) {
  const directory = mkdtempSync(join(tmpdir(), "capsule-sandbox-intent-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const state = join(directory, "intent.sqlite");
  const sandbox: Sandbox = {
    handle: { id: "sandbox-id", provider: "test", createdAt: "2026-01-01T00:00:00Z" },
    exec: vi.fn(),
    writeFile: vi.fn(),
    readFile: vi.fn(),
    listFiles: vi.fn(),
    destroy: vi.fn()
  };
  let owner: string | undefined;
  const create = vi.fn(async (request: CreateSandboxSpec) => {
    owner = request.labels?.owner;
    return sandbox;
  });
  const observe = vi.fn(async (_request: CreateSandboxSpec, expectedOwner: string) => (owner === expectedOwner ? sandbox : null));
  const scope = vi.fn(async () => "stable-sandbox-target");
  const operations: SandboxAdapter = { create, recovery: { scope, ownerLabel: "owner", observe } };
  const adapter: CapsuleAdapter = {
    name: "test",
    provider: "test",
    capabilities: { sandbox: { create: "native", exec: "native", destroy: "native", fileRead: "native", fileWrite: "native", fileList: "native" } },
    sandbox: operations
  };
  const receiptStore = new MemoryReceiptStore();
  const capsule = () => new Capsule({ adapter, sandboxStatePath: state, receipts: true, receiptStore });
  return { state, operations, sandbox, create, observe, scope, receiptStore, capsule };
}

test("reuses one create across SDK instances, records a recovery receipt and keeps input secrets out of state", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const original = await f.capsule().sandbox.create(spec);
  const replay = await f.capsule().sandbox.create(spec);
  expect(replay.handle).toEqual(original.handle);
  expect(f.receiptStore.receipts[0]?.metadata?.recovered).toBe(true);
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(f.observe.mock.calls.at(-1)?.[1]).toBe(f.create.mock.calls[0]?.[0].labels?.owner);
  const contents = readFileSync(f.state);
  expect(contents.includes(spec.env!.SECRET)).toBe(false);
  expect(contents.includes(spec.idempotencyKey!)).toBe(false);
});

test("denies ownership label overrides and unsupported recovery before provider reads", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  await expect(f.capsule().sandbox.create({ ...spec, labels: { owner: "forged" } })).rejects.toThrow(/reserved/);
  await expect(f.capsule().sandbox.create({ ...spec, idempotencyKey: undefined })).rejects.toThrow(/idempotencyKey/);
  await expect(f.capsule().sandbox.create({ ...spec, image: `--env=ACTUAL=${spec.image}` })).rejects.toThrow(/immutable image digest/);
  f.operations.recovery = undefined;
  await expect(f.capsule().sandbox.create(spec)).rejects.toThrow(/does not support/);
  expect(f.scope).not.toHaveBeenCalled();
  expect(f.create).not.toHaveBeenCalled();
  expect(existsSync(f.state)).toBe(false);
});

test("preserves the first provider failure and later reports an unresolved claimed intent", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const error = new ProviderValidationError("Image is missing.", { category: "validation", retryable: false });
  f.create.mockRejectedValueOnce(error);
  await expect(f.capsule().sandbox.create(spec)).rejects.toMatchObject({ code: error.code, message: error.message });
  await expect(f.capsule().sandbox.create(spec)).rejects.toBeInstanceOf(UnknownOutcomeError);
  expect(f.create).toHaveBeenCalledTimes(1);
});

test("does not return a sandbox from a different provider or a target that changed during observation", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.observe.mockResolvedValueOnce({ ...f.sandbox, handle: { ...f.sandbox.handle, provider: "another-provider" } });
  await expect(f.capsule().sandbox.create(spec)).rejects.toBeInstanceOf(UnknownOutcomeError);
  f.scope.mockResolvedValueOnce("stable-sandbox-target").mockResolvedValueOnce("changed-sandbox-target");
  await expect(f.capsule().sandbox.create(spec)).rejects.toBeInstanceOf(UnknownOutcomeError);
  expect(f.create).toHaveBeenCalledTimes(1);
});
