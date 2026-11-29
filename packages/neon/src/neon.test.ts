import { describe, expect, test, vi } from "vitest";
import { AdapterExecutionError, Capsule, ProviderRetryableError, runAdapterContract } from "@capsule-sdk/core";
import { neon } from "./index.js";

function response(body: unknown, status = 200): Response {
  return new Response(body === undefined ? undefined : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

describe("neon adapter", () => {
  test("runs the shared adapter contract suite", async () => {
    await runAdapterContract(neon());
  });

  test("creates a branch and retrieves connection URI", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (String(url).includes("/connection_uri")) {
        return response({ uri: "postgresql://role:pass@host/db?sslmode=require" });
      }
      return response(
        {
          branch: { id: "br_test", name: "pr-42", parent_id: "br_main", current_state: "ready" },
          endpoints: [{ id: "ep_test", type: "read_write" }]
        },
        201
      );
    }) as typeof fetch;

    const capsule = new Capsule({
      adapter: neon({ apiKey: "test", databaseName: "neondb", roleName: "neondb_owner", fetch: fetchMock }),
      receipts: true
    });
    const branch = await capsule.database.branch.create({ project: "project-1", parent: "br_main", name: "pr-42" });

    expect(branch.id).toBe("br_test");
    expect(branch.connectionString).toBe("postgresql://role:pass@host/db?sslmode=require");
    expect(branch.receipt?.supportLevel).toBe("native");
    expect(branch.receipt?.metadata).toMatchObject({
      providerApiVersion: "v2",
      runtimeVersion: process.version,
      adapterVersion: "0.1.1"
    });
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer test" });
    expect(calls[1]?.url).toContain("database_name=neondb");
  });

  test("keeps ttlMs advisory by default", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response({ branch: { id: "br_test", name: "pr-42", current_state: "ready" } }, 201));
    const capsule = new Capsule({ adapter: neon({ apiKey: "test", fetch: fetchMock }), receipts: true });
    const branch = await capsule.database.branch.create({ project: "project-1", name: "pr-42", ttlMs: 60_000 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).branch).toEqual({ name: "pr-42" });
    expect(branch).not.toHaveProperty("expiresAt");
    expect(branch.receipt?.metadata).toMatchObject({ ttlMs: 60_000 });
  });

  test("sends a native expiration and checks the created branch's schedule", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00.250Z"));
    try {
      const providerBranch = { id: "br_test", name: "pr-42", current_state: "ready" };
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(response({ branch: providerBranch }, 201))
        .mockResolvedValueOnce(response({ branch: { ...providerBranch, expires_at: "2030-01-01T01:01:00+01:00" } }));
      const capsule = new Capsule({ adapter: neon({ apiKey: "test", branchExpiration: "native", fetch: fetchMock }), receipts: true });
      const branch = await capsule.database.branch.create({ project: "project-1", name: "pr-42", ttlMs: 60_000 });

      expect(fetchMock.mock.calls.map(([url, options]) => [String(url), options?.method])).toEqual([
        ["https://console.neon.tech/api/v2/projects/project-1/branches", "POST"],
        ["https://console.neon.tech/api/v2/projects/project-1/branches/br_test", "GET"]
      ]);
      expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).branch).toEqual({
        name: "pr-42",
        expires_at: "2030-01-01T00:01:00Z"
      });
      expect(branch).toMatchObject({ status: "ready", expiresAt: "2030-01-01T00:01:00Z" });
      expect(branch.receipt?.metadata).toMatchObject({ expiresAt: branch.expiresAt });
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not set an expiration if the opted-in caller omits ttlMs", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response({ branch: { id: "br_test", name: "pr-42" } }, 201));
    const capsule = new Capsule({ adapter: neon({ apiKey: "test", branchExpiration: "native", fetch: fetchMock }) });
    const branch = await capsule.database.branch.create({ project: "project-1", name: "pr-42" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).branch).toEqual({ name: "pr-42" });
    expect(branch).not.toHaveProperty("expiresAt");
  });

  test.each([0, 999, 1_500.5, Infinity, 2_592_000_001])("refuses an invalid native TTL of %s before creating a branch", async (ttlMs) => {
    const fetchMock = vi.fn<typeof fetch>();
    const capsule = new Capsule({ adapter: neon({ apiKey: "test", branchExpiration: "native", fetch: fetchMock }) });
    await expect(capsule.database.branch.create({ project: "project-1", name: "pr-42", ttlMs })).rejects.toThrow("requires ttlMs between");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each([null, "2030-01-01T00:01:01Z"])("does not report a native schedule when Neon returned %s", async (expires_at) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    try {
      const providerBranch = { id: "br_test", name: "pr-42", current_state: "ready" };
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(response({ branch: providerBranch }, 201))
        .mockResolvedValueOnce(response({ branch: { ...providerBranch, expires_at } }))
        .mockResolvedValueOnce(response(undefined, 204));
      const capsule = new Capsule({ adapter: neon({ apiKey: "test", branchExpiration: "native", fetch: fetchMock }) });

      await expect(capsule.database.branch.create({ project: "project-1", name: "pr-42", ttlMs: 60_000 })).rejects.toMatchObject({
        message: expect.stringContaining("did not confirm the requested branch expiration"),
        effects: { cleanup: { status: "pending", residual: [{ nativeId: "br_test", scope: { project: "project-1" } }] } }
      });
      expect(fetchMock.mock.calls.map(([, options]) => options?.method)).toEqual(["POST", "GET", "DELETE"]);
      expect(String(fetchMock.mock.calls[2]?.[0])).toBe("https://console.neon.tech/api/v2/projects/project-1/branches/br_test?hard_delete=true");
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not attempt cleanup when the create response identifies a branch in another project", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(response({ branch: { id: "br_test", name: "pr-42", project_id: "project-2" } }, 201));
    const capsule = new Capsule({ adapter: neon({ apiKey: "test", branchExpiration: "native", fetch: fetchMock }) });

    await expect(capsule.database.branch.create({ project: "project-1", name: "pr-42", ttlMs: 60_000 })).rejects.toMatchObject({
      effects: { outcome: "unknown", resources: [], cleanup: { status: "not-attempted" } }
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("best-effort deletes a created branch when connection URI retrieval fails", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (String(url).includes("/connection_uri")) {
        return response({ message: "connection uri failed" }, 500);
      }
      if (init?.method === "DELETE") {
        return response(undefined, 204);
      }
      return response({ branch: { id: "br_test", name: "pr-42", parent_id: "br_main", current_state: "ready" } }, 201);
    }) as typeof fetch;
    const capsule = new Capsule({
      adapter: neon({ apiKey: "test", databaseName: "neondb", roleName: "neondb_owner", fetch: fetchMock }),
      receipts: true
    });

    let thrown: unknown;
    try {
      await capsule.database.branch.create({ project: "project-1", parent: "br_main", name: "pr-42" });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ProviderRetryableError);
    expect(thrown).toBeInstanceOf(AdapterExecutionError);
    expect((thrown as Error).message).toBe("connection uri failed");
    expect((thrown as AdapterExecutionError).cause).toMatchObject({
      providerError: { category: "retryable", retryable: true, status: 500 }
    });
    expect(calls.map((call) => [call.init.method ?? "GET", call.url])).toEqual([
      ["POST", "https://console.neon.tech/api/v2/projects/project-1/branches"],
      ["GET", "https://console.neon.tech/api/v2/projects/project-1/connection_uri?branch_id=br_test&database_name=neondb&role_name=neondb_owner"],
      ["DELETE", "https://console.neon.tech/api/v2/projects/project-1/branches/br_test?hard_delete=true"]
    ]);
  });

  test("deletes a branch", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return response(undefined, 204);
    }) as typeof fetch;
    const capsule = new Capsule({ adapter: neon({ apiKey: "test", fetch: fetchMock }), receipts: true });
    const deleted = await capsule.database.branch.delete({ project: "project-1", branchId: "br_test", hardDelete: true });

    expect(deleted.status).toBe("deleted");
    expect(deleted.receipt?.type).toBe("database.branch.delete");
    expect(calls[0]?.init.method).toBe("DELETE");
    expect(calls[0]?.url).toContain("hard_delete=true");
  });

  test("treats deleting an already-absent branch as idempotent success", async () => {
    const fetchMock = (async () => response({ message: "branch not found" }, 404)) as typeof fetch;
    const capsule = new Capsule({ adapter: neon({ apiKey: "test", fetch: fetchMock }), receipts: true });
    const deleted = await capsule.database.branch.delete({ project: "project-1", branchId: "br_gone", hardDelete: true });

    expect(deleted.status).toBe("deleted");
    expect(deleted.receipt?.policy?.notes).toContain("Branch was already absent; delete treated as idempotent success.");
  });

  test("rejects invalid resource IDs before sending a delete request", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const capsule = new Capsule({ adapter: neon({ apiKey: "test", fetch: fetchMock }) });

    await expect(capsule.database.branch.delete({ project: "project-1", branchId: ".." })).rejects.toThrow("valid project ID and branch ID");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("keeps deletion pending if the branch is still visible after the operations finish", async () => {
    const branch = { id: "br_test", name: "preview", project_id: "project-1" };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(response({ branch, operations: [{ id: "op_1", status: "finished" }] }))
      .mockResolvedValueOnce(response({ branch }));
    const capsule = new Capsule({ adapter: neon({ apiKey: "test", fetch }) });

    await expect(capsule.database.branch.delete({ project: "project-1", branchId: "br_test" })).rejects.toMatchObject({
      code: "CAPSULE_OPERATION_PENDING",
      state: "branch_still_visible",
      resource: { nativeId: "br_test", scope: { project: "project-1" } }
    });
  });

  test("resets a branch from a source branch", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return response({ branch: { id: "br_target", name: "target", parent_id: "br_source", current_state: "ready" } });
    }) as typeof fetch;
    const capsule = new Capsule({ adapter: neon({ apiKey: "test", fetch: fetchMock }), receipts: true });
    const reset = await capsule.database.branch.reset({
      project: "project-1",
      branchId: "br_target",
      sourceBranchId: "br_source",
      pointInTime: "2026-05-13T00:00:00Z",
      preserveUnderName: "target-before-reset"
    });

    expect(reset.status).toBe("ready");
    expect(reset.receipt?.type).toBe("database.branch.reset");
    expect(reset.receipt?.supportLevel).toBe("native");
    expect(calls[0]?.url).toBe("https://console.neon.tech/api/v2/projects/project-1/branches/br_target/restore");
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      source_branch_id: "br_source",
      source_timestamp: "2026-05-13T00:00:00Z",
      preserve_under_name: "target-before-reset"
    });
  });

  test("requires point-in-time input for Neon self-restore", async () => {
    const fetchMock = (async () => response({})) as typeof fetch;
    const capsule = new Capsule({ adapter: neon({ apiKey: "test", fetch: fetchMock }) });

    await expect(capsule.database.branch.reset({ project: "project-1", branchId: "br_target", sourceBranchId: "br_target" })).rejects.toThrow(
      "self-restore requires pointInTime or sourceLsn"
    );
  });
});
