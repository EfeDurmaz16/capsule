import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupWorkspace, migrateWorkspace, openWorkspace, workspaceStatus } from "./index.js";
import { acquire, ProvisioningRolledBack } from "./state.js";
import { dockerBackend, destroyDocker, preflightDocker } from "./docker.js";
import { cloudBackend, destroyCloud } from "./cloud.js";

const fake = vi.hoisted(() => ({
  open: vi.fn(async ({ key }: { key: string }) => ({ sandboxId: key, env: { id: key }, close: vi.fn(), destroy: vi.fn(), quiesce: vi.fn() })),
  restore: vi.fn(),
  snapshot: vi.fn(async () => ({ sha256: "abc" }))
}));
vi.mock("./docker.js", () => ({ dockerBackend: fake.open, preflightDocker: vi.fn(), destroyDocker: vi.fn() }));
vi.mock("./cloud.js", () => ({ cloudBackend: vi.fn(fake.open), preflightCloud: vi.fn(), destroyCloud: vi.fn() }));
vi.mock("./snapshot.js", () => ({ restore: fake.restore, snapshot: fake.snapshot }));
const roots: string[] = [];
function setup() {
  const stateDir = mkdtempSync(join(tmpdir(), "pi-lease-"));
  roots.push(stateDir);
  return { apiKey: () => "fixture-only", scope: "team", conversationId: "1", stateDir, image: "docker-test" };
}
const cloud = { provider: "e2b" as const, image: "template" };
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.clearAllMocks();
});

it("locks before provisioning and binds the Harness callback to one conversation", async () => {
  const options = setup();
  const opening = openWorkspace(options);
  await expect(openWorkspace(options)).rejects.toThrow(/busy/);
  const client = await opening;
  expect(client.environment({ conversationId: 1 })).toBe(client.env);
  expect(() => client.environment({ conversationId: 2 })).toThrow();
  await expect(cleanupWorkspace(options, 0)).rejects.toThrow(/busy/);
  expect(dockerBackend).toHaveBeenCalledTimes(1);
  await Promise.all([client.close(), client.close()]);
  expect(() => client.environment({ conversationId: 1 })).toThrow();
  await expect(client.destroy()).rejects.toThrow(/closed/);
  expect(await cleanupWorkspace(options, 60000)).toBe(true);
  expect(await cleanupWorkspace(options, 0)).toBe(false);
  const fresh = await openWorkspace(options);
  expect(fresh.env.id).not.toBe(client.env.id);
  await fresh.destroy();
});

it("does not persist a failed preflight or accept a changed specification", async () => {
  const options = setup();
  vi.mocked(preflightDocker).mockRejectedValueOnce(new Error("missing image"));
  await expect(openWorkspace(options)).rejects.toThrow(/missing/);
  expect(workspaceStatus(options).provider).toBeUndefined();
  const workspace = await openWorkspace({ ...options, image: "corrected" });
  await workspace.close();
  await expect(openWorkspace(options)).rejects.toThrow(/target changed/);
});

it("keeps the source authoritative on failed restore, then commits before retiring it", async () => {
  const options = setup();
  const workspace = await openWorkspace(options);
  await workspace.close();
  fake.restore.mockRejectedValueOnce(new Error("hash mismatch"));
  await expect(migrateWorkspace(options, cloud, ["file"])).rejects.toThrow(/hash/);
  expect(workspaceStatus(options).sandboxId).toBe(workspace.sandboxId);
  vi.mocked(destroyDocker).mockRejectedValueOnce(new Error("unavailable"));
  const result = await migrateWorkspace(options, cloud, ["file"]);
  expect(result.cleanupPending).toBe(true);
  await expect(openWorkspace(options)).rejects.toThrow(/target changed/);
  expect(await cleanupWorkspace(options)).toBe(true);
  expect(workspaceStatus(options)).toMatchObject({ provider: "e2b", sandboxId: result.sandboxId, cleanupPending: false });
  expect(await cleanupWorkspace(options, 0)).toBe(false);
  expect(destroyCloud).toHaveBeenCalledTimes(1);
});

it("reconciles interrupted provisioning without creating a replacement", async () => {
  const options = setup();
  const lease = acquire(options);
  lease.state.pending = { ...cloud, generation: lease.state.next++ };
  lease.save();
  lease.release();
  vi.mocked(destroyCloud).mockRejectedValueOnce(new Error("unknown"));
  await expect(cleanupWorkspace(options)).rejects.toThrow(/unknown/);
  expect(workspaceStatus(options).cleanupPending).toBe(true);
  await cleanupWorkspace(options);
  expect(cloudBackend).not.toHaveBeenCalled();
  expect(workspaceStatus(options).cleanupPending).toBe(false);
});

it("retires a failed setup only after confirmed teardown", async () => {
  const options = setup();
  fake.open.mockRejectedValueOnce(new ProvisioningRolledBack("removed"));
  await expect(openWorkspace(options)).rejects.toThrow("removed");
  expect(workspaceStatus(options).provider).toBeUndefined();
  fake.open.mockRejectedValueOnce(new Error("lost response"));
  await expect(openWorkspace(options)).rejects.toThrow("lost response");
  expect(workspaceStatus(options).provider).toBe("docker");
  const recovered = await openWorkspace(options);
  const keys = fake.open.mock.calls.map(([params]) => params.key);
  expect(keys[1]).not.toBe(keys[0]);
  expect(keys[2]).toBe(keys[1]);
  await recovered.destroy();
});

it("resolves only the requested provider and never persists credentials", async () => {
  const apiKey = vi.fn((provider: string) => "test-secret-" + provider);
  const options = { ...setup(), apiKey };
  const w = await openWorkspace(options);
  await w.close();
  expect(apiKey).not.toHaveBeenCalled();
  await migrateWorkspace(options, cloud, ["file"]);
  expect(apiKey.mock.calls.every(([p]) => p === "e2b")).toBe(true);
  expect(cloudBackend).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "test-secret-e2b" }));
  const lease = acquire(options);
  try {
    expect(JSON.stringify(lease.state)).not.toContain("test-secret");
  } finally {
    lease.release();
  }
  await expect(
    cleanupWorkspace(
      {
        ...options,
        apiKey() {
          throw new Error("private");
        }
      },
      0
    )
  ).rejects.toThrow(/^E2B_API_KEY required$/);
  await cleanupWorkspace(options, 0);
});
