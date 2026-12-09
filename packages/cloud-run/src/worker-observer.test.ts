import { afterEach, expect, test, vi } from "vitest";
import { createCloudRunWorkerObserver, type CloudRunWorkerGrant } from "./index.js";

const identity = { tenantId: "tenant", workerId: "worker", sessionId: "session", jobId: "job", attemptId: "attempt" };
const service = {
  name: "projects/101/locations/us-central1/services/api",
  uid: "original",
  generation: "9",
  observedGeneration: "9",
  terminalCondition: { state: "CONDITION_SUCCEEDED", message: "private-sentinel" },
  template: { containers: [{ env: [{ value: "private-sentinel" }] }] }
};
function fixture() {
  const grant: CloudRunWorkerGrant = {
    ...identity,
    projectNumber: "101",
    location: "us-central1",
    serviceId: "api",
    serviceUid: "original",
    generation: "9",
    serviceAccountUniqueId: "401",
    expiresAtMs: Date.now() + 60_000
  };
  const request = new Request("https://worker.example/?serviceId=other", { headers: { authorization: "Bearer guest-sentinel" } });
  const deps = {
    authenticate: vi.fn(async (_request: Request) => ({ ...identity })),
    isCurrent: vi.fn(async (_grant: Readonly<CloudRunWorkerGrant>) => true),
    getBrokerAuthorization: vi.fn(async () => "Bearer broker-sentinel"),
    fetch: vi.fn<typeof fetch>()
  };
  const observer = createCloudRunWorkerObserver(grant, deps);
  return { grant, request, deps, observer };
}
const lease = (label = "read-sentinel", ms = 600_000) => Response.json({ accessToken: label, expireTime: new Date(Date.now() + ms).toISOString() });
afterEach(() => vi.restoreAllMocks());

test("pins both endpoints and obtains a separate server credential for each observation", async () => {
  const { grant, request, deps, observer } = fixture();
  grant.serviceId = "other";
  for (const label of ["read-a", "read-b"]) {
    deps.fetch.mockResolvedValueOnce(lease(label)).mockResolvedValueOnce(Response.json(service));
    expect(await observer.observe(request)).toBe("ready");
    const [mint, read] = deps.fetch.mock.calls.slice(-2);
    expect(String(mint[0])).toBe("https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/401:generateAccessToken");
    expect(mint[1]).toMatchObject({ method: "POST", redirect: "error" });
    expect(new Headers(mint[1]?.headers).get("authorization")).toBe("Bearer broker-sentinel");
    expect(String(read[0])).toBe("https://run.googleapis.com/v2/" + service.name);
    expect(read[1]).toMatchObject({ method: "GET", redirect: "error" });
    expect(new Headers(read[1]?.headers).get("authorization")).toBe("Bearer " + label);
    expect(JSON.stringify(observer)).toBe("{}");
  }
  expect(deps.fetch).toHaveBeenCalledTimes(4);
});

test.each(Object.keys(identity))("rejects the wrong %s before IAM", async (key) => {
  const { request, deps, observer } = fixture();
  deps.authenticate.mockResolvedValue({ ...identity, [key]: "other" });
  expect(await observer.observe(request)).toBe("rejected");
  expect(deps.getBrokerAuthorization).not.toHaveBeenCalled();
  expect(deps.fetch).not.toHaveBeenCalled();
});

test("rejects malformed resources and grants longer than ten minutes", () => {
  const { grant, deps } = fixture();
  for (const patch of [
    { expiresAtMs: Date.now() + 700_000 },
    { expiresAtMs: NaN },
    { expiresAtMs: Date.now() },
    { location: "../other" },
    { projectNumber: "abc" },
    { serviceId: "api?query" },
    { serviceUid: "" },
    { serviceAccountUniqueId: "email@example.org" },
    { generation: "0" }
  ]) {
    expect(() => createCloudRunWorkerObserver({ ...grant, ...patch }, deps)).toThrow(/Invalid/);
  }
});

test.each([0, 1, 2, 3])("denies a superseded assignment at check %i", async (stage) => {
  const { request, deps, observer } = fixture();
  deps.fetch.mockResolvedValueOnce(lease()).mockResolvedValueOnce(Response.json(service));
  for (let i = 0; i < stage; i++) deps.isCurrent.mockResolvedValueOnce(true);
  deps.isCurrent.mockResolvedValueOnce(false);
  expect(await observer.observe(request)).toBe("rejected");
  expect(deps.fetch).toHaveBeenCalledTimes(Math.max(0, stage - 1));
});

test("revoking while obtaining broker credentials also blocks a late mint", async () => {
  const { request, deps, observer } = fixture();
  deps.getBrokerAuthorization.mockImplementation(async () => {
    observer.revoke();
    return "Bearer late";
  });
  expect(await observer.observe(request)).toBe("rejected");
  expect(await observer.observe(request)).toBe("rejected");
  expect(deps.fetch).not.toHaveBeenCalled();
});

test("revoke aborts the in-flight read and suppresses its result", async () => {
  const { request, deps, observer } = fixture();
  let signal: AbortSignal | null | undefined;
  deps.fetch.mockResolvedValueOnce(lease()).mockImplementationOnce(async (_, init) => {
    signal = init?.signal;
    observer.revoke();
    return Response.json(service);
  });
  expect(await observer.observe(request)).toBe("rejected");
  expect(signal?.aborted).toBe(true);
});

test.each(["grant", "lease"])("suppresses replies after %s expiry", async (kind) => {
  const { request, deps, observer } = fixture();
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  deps.fetch.mockResolvedValueOnce(lease("token", kind === "grant" ? 600_000 : 10_000)).mockImplementationOnce(async () => {
    clock.mockReturnValue(start + (kind === "grant" ? 65_000 : 15_000));
    return Response.json(service);
  });
  expect(await observer.observe(request)).toBe("rejected");
  expect(deps.fetch).toHaveBeenCalledTimes(2);
});

test.each([
  [{ name: service.name + "-other" }, "rejected"],
  [{ uid: "replacement" }, "rejected"],
  [{ generation: "10" }, "rejected"],
  [{ deleteTime: "deleted" }, "rejected"],
  [{ observedGeneration: "8" }, "pending"],
  [{ reconciling: true }, "pending"],
  [{ terminalCondition: { state: "CONDITION_FAILED" } }, "failed"],
  [{ observedGeneration: "8", terminalCondition: { state: "CONDITION_FAILED" } }, "failed"],
  [{ observedGeneration: "8", reconciling: true, terminalCondition: { state: "CONDITION_FAILED" } }, "pending"],
  [{ terminalCondition: null }, "unknown"]
] as const)("projects only bounded status for %j", async (patch, status) => {
  const { request, deps, observer } = fixture();
  deps.fetch.mockResolvedValueOnce(lease()).mockResolvedValueOnce(Response.json({ ...service, ...patch }));
  expect(await observer.observe(request)).toBe(status);
});

test("denies by default when the authority throws and never forwards diagnostics", async () => {
  const { request, deps, observer } = fixture();
  deps.isCurrent.mockRejectedValueOnce(new Error("private-sentinel"));
  expect(await observer.observe(request)).toBe("rejected");
  expect(deps.fetch).not.toHaveBeenCalled();
  deps.fetch.mockResolvedValueOnce(lease()).mockRejectedValueOnce(new Error("private-sentinel"));
  expect(await observer.observe(request)).toBe("unknown");
  expect(deps.fetch).toHaveBeenCalledTimes(2);
});

test("a caller disconnect aborts IAM and a late lease never reaches Cloud Run", async () => {
  const { deps, observer } = fixture();
  const abort = new AbortController();
  let signal: AbortSignal | null | undefined;
  deps.fetch.mockImplementationOnce(async (_, init) => {
    signal = init?.signal;
    abort.abort();
    return lease();
  });
  expect(await observer.observe(new Request("https://worker.example", { signal: abort.signal }))).toBe("rejected");
  expect(signal?.aborted).toBe(true);
  expect(deps.fetch).toHaveBeenCalledTimes(1);
});
