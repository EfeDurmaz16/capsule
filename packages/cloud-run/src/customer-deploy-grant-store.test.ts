import { fork } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { afterEach, expect, test, vi } from "vitest";
import { CustomerDeployGrantStore } from "./customer-deploy-grant-store.js";
import { deployCustomerCloudRun, type CustomerDeployGrant } from "./customer-deploy.js";

const tempDirs: string[] = [];
const binding = {
  id: "grant",
  tenantId: "tenant",
  subject: "user",
  operation: "service.deploy",
  projectNumber: "101",
  location: "us-central1",
  serviceId: "api",
  serviceAccountUniqueId: "401",
  image: `registry.example/example/api@sha256:${"a".repeat(64)}`
} as const;
const claim = { grantId: binding.id, tenantId: binding.tenantId, subject: binding.subject, serviceId: binding.serviceId };

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "capsule-grants-"));
  tempDirs.push(directory);
  return { directory, path: join(directory, "grants.sqlite") };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

test("requires a private owned directory and regular file before opening SQLite", () => {
  const { directory, path } = fixture();
  chmodSync(directory, 0o755);
  expect(() => new CustomerDeployGrantStore(path)).toThrow(/private directory/);
  chmodSync(directory, 0o700);
  const misleadingTarget = join(directory, "not-the-database");
  writeFileSync(misleadingTarget, "unchanged", { mode: 0o600 });
  symlinkSync(misleadingTarget, path);
  expect(() => new CustomerDeployGrantStore(path)).toThrow();
  expect(readFileSync(misleadingTarget, "utf8")).toBe("unchanged");
  rmSync(path);
  writeFileSync(path, "", { mode: 0o644 });
  expect(() => new CustomerDeployGrantStore(path)).toThrow(/private file/);
});

test("matches the full binding and leaves mismatched or expired grants unconsumed", () => {
  const { path } = fixture();
  const store = new CustomerDeployGrantStore(path);
  const grant = { ...binding, expiresAtMs: Date.now() + 60_000 };
  try {
    store.seed(grant);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    for (const key of ["grantId", "tenantId", "subject", "serviceId"] as const) {
      expect(store.claim({ ...claim, [key]: "other" })).toBeUndefined();
    }
    expect(() => store.seed({ ...grant, id: "other-operation", operation: "service.delete" } as unknown as CustomerDeployGrant)).toThrow();
    vi.spyOn(Date, "now").mockReturnValueOnce(grant.expiresAtMs);
    expect(store.claim(claim)).toBeUndefined();
    const inspect = new DatabaseSync(path, { readOnly: true });
    try {
      expect(inspect.prepare("SELECT claimed_at_ms FROM customer_deploy_grants WHERE id = ?").get(binding.id)).toEqual({ claimed_at_ms: null });
    } finally {
      inspect.close();
    }
    expect(store.claim(claim)).toEqual(grant);
    expect(store.claim(claim)).toBeUndefined();
    expect(() => store.seed(grant)).toThrow();
  } finally {
    store.close();
  }
});

test("returns a bounded busy error without consuming the grant when another connection holds the lock", () => {
  const { path } = fixture();
  const store = new CustomerDeployGrantStore(path);
  const blocker = new DatabaseSync(path);
  const grant = { ...binding, expiresAtMs: Date.now() + 60_000 };
  try {
    store.seed(grant);
    blocker.exec("BEGIN IMMEDIATE");
    expect(() => store.claim(claim)).toThrow(/locked/);
    blocker.exec("ROLLBACK");
    expect(store.claim(claim)).toEqual(grant);
  } finally {
    blocker.close();
    store.close();
  }
});

test("two independent Node processes opening one database produce one committed claim", async () => {
  const { directory, path } = fixture();
  const grant = { ...binding, expiresAtMs: Date.now() + 60_000 };
  const seed = new CustomerDeployGrantStore(path);
  try {
    seed.seed(grant);
  } finally {
    seed.close();
  }

  // Exercise the source as emitted JavaScript in the Node processes, with no Vitest loader.
  const source = readFileSync(new URL("./customer-deploy-grant-store.ts", import.meta.url), "utf8");
  const { outputText } = transpileModule(source, { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } });
  writeFileSync(join(directory, "store.mjs"), outputText);
  const worker = join(directory, "claim.mjs");
  writeFileSync(
    worker,
    `import { CustomerDeployGrantStore } from "./store.mjs";
const store = new CustomerDeployGrantStore(process.argv[2]);
process.once("message", (input) => {
  const result = store.claim(input);
  store.close();
  process.send({ grant: result ?? null }, () => process.disconnect());
});
process.send("ready");
`
  );

  const children = Array.from({ length: 2 }, () => fork(worker, [path], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] }));
  const closed = children.map((child) => once(child, "exit"));
  try {
    const ready = await Promise.all(children.map((child) => once(child, "message").then(([value]) => value)));
    expect(ready).toEqual(["ready", "ready"]);
    const results = children.map((child) => once(child, "message").then(([value]) => value.grant));
    for (const child of children) child.send(claim);
    const winners = await Promise.all(results);
    expect(winners.filter((value) => value !== null)).toEqual([grant]);
    expect(winners.filter((value) => value === null)).toEqual([null]);
    expect(await Promise.all(closed)).toEqual([
      [0, null],
      [0, null]
    ]);
    const reopened = new CustomerDeployGrantStore(path);
    try {
      expect(reopened.claim(claim)).toBeUndefined();
      expect(() => reopened.seed(grant)).toThrow();
    } finally {
      reopened.close();
    }
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(closed);
  }
});

test("backs the C5 deploy callback without persisting either bearer", async () => {
  const { path } = fixture();
  const store = new CustomerDeployGrantStore(path);
  try {
    store.seed({ ...binding, expiresAtMs: Date.now() + 60_000 });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ accessToken: "lease-private-sentinel", expireTime: new Date(Date.now() + 600_000).toISOString() }))
      .mockResolvedValueOnce(Response.json({ name: "projects/101/locations/us-central1/operations/pending" }));
    const deploy = () =>
      deployCustomerCloudRun(
        new Request("https://caller.example"),
        { grantId: binding.id, serviceId: binding.serviceId },
        {
          authenticate: async () => ({ tenantId: binding.tenantId, subject: binding.subject }),
          claimGrant: async (input) => store.claim(input),
          fetch,
          getBrokerAuthorization: async () => "Bearer broker-private-sentinel"
        }
      );
    await expect(deploy()).resolves.toEqual({ status: "accepted" });
    await expect(deploy()).resolves.toEqual({ status: "rejected" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(readFileSync(path).includes("private-sentinel")).toBe(false);
  } finally {
    store.close();
  }
});

test("revocation fences pending grants across reopen before broker or provider access", async () => {
  const { path } = fixture();
  const grant = { ...binding, expiresAtMs: Date.now() + 60_000 };
  const issuer = new CustomerDeployGrantStore(path);
  try {
    issuer.seed(grant);
    for (const key of ["tenantId", "subject", "serviceId"] as const) {
      expect(issuer.revoke({ ...claim, [key]: "other" })).toBe(false);
    }
    expect(issuer.revoke(claim)).toBe(true);
    expect(issuer.revoke(claim)).toBe(false);
  } finally {
    issuer.close();
  }
  const store = new CustomerDeployGrantStore(path);
  const getBrokerAuthorization = vi.fn(async () => "Bearer test");
  const fetch = vi.fn<typeof globalThis.fetch>();
  try {
    const deploy = (tenantId: string, grantId: string) =>
      deployCustomerCloudRun(
        new Request("https://caller.example"),
        { grantId, serviceId: binding.serviceId },
        {
          authenticate: async () => ({ tenantId, subject: binding.subject }),
          claimGrant: async (input) => store.claim(input),
          getBrokerAuthorization,
          fetch
        }
      );
    store.seed({ ...grant, id: "replacement" });
    await expect(deploy(binding.tenantId, binding.id)).resolves.toEqual({ status: "rejected" });
    await expect(deploy("other", "replacement")).resolves.toEqual({ status: "rejected" });
    expect(getBrokerAuthorization).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    const replacement = { ...claim, grantId: "replacement" };
    expect(store.claim(replacement)?.id).toBe("replacement");
    expect(store.revoke(replacement)).toBe(false);
  } finally {
    store.close();
  }
});
