import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import type { CapsuleAdapter, ServiceAdapter } from "./adapters.js";
import { Capsule } from "./capsule.js";
import type { DeployServiceSpec, ServiceDeployment } from "./types.js";

const spec: DeployServiceSpec = {
  name: "api",
  image: "api@sha256:" + "a".repeat(64),
  idempotencyKey: "user-defined-deploy-key",
  env: { SECRET: "confidential-environment-value" }
};

function fixture(onTestFinished: (cleanup: () => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), "capsule-deploy-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, "deploy.sqlite");
  let owner: string | undefined;
  const ready: ServiceDeployment = { provider: "test", id: "svc-1", name: "api", status: "ready", metadata: { revision: "1" } };
  const deploy = vi.fn(async (request: DeployServiceSpec) => {
    if (owner !== undefined) throw new Error("Duplicate create");
    owner = request.labels?.owner;
    return ready;
  });
  const observe = vi.fn(async (_spec: DeployServiceSpec, expectedOwner: string): Promise<ServiceDeployment | null> => {
    if (!owner) return null;
    if (owner !== expectedOwner) throw new Error("Owner mismatch");
    return ready;
  });
  const recovery = { scope: "test-scope", ownerLabel: "owner", observe };
  const service: ServiceAdapter = { deploy, recovery };
  const adapter: CapsuleAdapter = {
    name: "test",
    provider: "test",
    service,
    capabilities: { service: { deploy: "native", update: "unsupported", status: "native", delete: "unsupported", url: "unsupported", logs: "unsupported" } }
  };
  return { state, adapter, service, recovery, deploy, observe, capsule: () => new Capsule({ adapter, deploymentStatePath: state, receipts: true }) };
}

test("concurrent deploy and replay reuse ownership across SDK instances and keep secrets out of state", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const [one, two] = await Promise.all([f.capsule().service.deploy(spec), f.capsule().service.deploy(spec)]);
  expect(one.id).toBe(two.id);
  const resumed = await f.capsule().service.deploy(spec);
  expect(resumed.receipt?.metadata?.recovered).toBe(true);
  expect(f.deploy).toHaveBeenCalledTimes(1);
  expect(f.observe.mock.calls.at(-1)?.[1]).toBe(f.deploy.mock.calls[0][0].labels?.owner);
  const state = readFileSync(f.state);
  expect(state.includes(spec.env!.SECRET)).toBe(false);
  expect(state.includes(spec.idempotencyKey!)).toBe(false);
});

test("changed deploy intent or adapter scope cannot reuse a key", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  await f.capsule().service.deploy(spec);
  await expect(f.capsule().service.deploy({ ...spec, env: { SECRET: "changed" } })).rejects.toThrow(/bound to another/);
  f.recovery.scope = "different-endpoint";
  await expect(f.capsule().service.deploy(spec)).rejects.toThrow(/bound to another/);
  expect(f.deploy).toHaveBeenCalledTimes(1);
});

test("unsupported recovery, missing key and reserved ownership fail before create", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  await expect(f.capsule().service.deploy({ ...spec, idempotencyKey: undefined })).rejects.toThrow(/idempotencyKey/);
  await expect(f.capsule().service.deploy({ ...spec, labels: { owner: "forged" } })).rejects.toThrow(/reserved/);
  f.service.recovery = undefined;
  await expect(f.capsule().service.deploy(spec)).rejects.toThrow(/does not support/);
  expect(f.deploy).not.toHaveBeenCalled();
  expect(existsSync(f.state)).toBe(false);
});

test("an older example intent cannot be adopted as a fresh SDK deployment", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const db = new DatabaseSync(f.state);
  db.exec("CREATE TABLE intent (owner TEXT)");
  db.close();
  await expect(f.capsule().service.deploy(spec)).rejects.toThrow(/earlier deployment example/);
  expect(f.deploy).not.toHaveBeenCalled();
});

test("known pending deployment returns immediately with its observed status and later becomes ready", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.observe.mockResolvedValueOnce({ id: "svc-1", provider: "test", name: "api", status: "deploying" });
  expect((await f.capsule().service.deploy(spec)).status).toBe("deploying");
  expect(f.observe).toHaveBeenCalledTimes(1);
  expect((await f.capsule().service.deploy(spec)).status).toBe("ready");
  expect(f.deploy).toHaveBeenCalledTimes(1);
});

test("fresh approval may resume the same deployment but a denied grant blocks replay", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const deploy = (id: string, approved: boolean) =>
    new Capsule({
      adapter: f.adapter,
      deploymentStatePath: f.state,
      receipts: true,
      policy: { approvals: { required: true } }
    }).service.deploy({ ...spec, approval: { id, approved, capabilities: ["service.deploy"] } });
  expect((await deploy("original", true)).status).toBe("ready");
  await expect(deploy("denied", false)).rejects.toThrow(/approval/i);
  const resumed = await deploy("fresh", true);
  expect(resumed.status).toBe("ready");
  expect(resumed.receipt?.policy.applied.approvals?.required).toBe(true);
  expect(f.deploy).toHaveBeenCalledTimes(1);
  expect(f.observe).toHaveBeenCalledTimes(2);
});

test("a trusted promotion binds a winner and target before any adapter call, including on replay", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const grant = { id: "release-1", image: spec.image!, provider: "test", scope: "test-scope", serviceName: "api" };
  const resolve = vi.fn(async (_key: string): Promise<typeof grant | null> => grant);
  const deploy = (request = spec) =>
    new Capsule({
      adapter: f.adapter,
      deploymentStatePath: f.state,
      resolveServicePromotion: resolve
    }).service.deploy(request);
  const validate = vi.fn();
  f.service.recovery!.validate = validate;
  await expect(new Capsule({ adapter: f.adapter, resolveServicePromotion: resolve }).service.deploy(spec)).rejects.toThrow(/durable/);
  for (const invalid of [null, { ...grant, provider: "other" }, { ...grant, scope: "other" }, { ...grant, serviceName: "other" }]) {
    resolve.mockResolvedValueOnce(invalid);
    await expect(deploy()).rejects.toThrow(/promotion/);
  }
  await expect(deploy({ ...spec, image: "api@sha256:" + "b".repeat(64) })).rejects.toThrow(/promotion/);
  await expect(deploy({ ...spec, source: { path: "." } })).rejects.toThrow(/promotion/);
  expect(existsSync(f.state)).toBe(false);
  expect(validate).not.toHaveBeenCalled();
  expect(f.deploy).not.toHaveBeenCalled();
  expect(f.observe).not.toHaveBeenCalled();
  expect((await deploy()).status).toBe("ready");
  resolve.mockResolvedValueOnce(null);
  await expect(deploy()).rejects.toThrow(/promotion/);
  resolve.mockResolvedValueOnce({ ...grant, id: "replacement" });
  await expect(deploy()).rejects.toThrow(/bound to another/);
  await expect(f.capsule().service.deploy(spec)).rejects.toThrow(/bound to another/);
  expect(f.observe).toHaveBeenCalledTimes(1);
  expect((await deploy()).status).toBe("ready");
  expect(f.deploy).toHaveBeenCalledTimes(1);
  expect(resolve).toHaveBeenCalledWith(spec.idempotencyKey);
});
