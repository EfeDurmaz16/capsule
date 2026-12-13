import { Daytona, type Sandbox } from "@daytona/sdk";
import { afterEach, expect, it, vi } from "vitest";
import { daytonaWorkerClient } from "./worker-client.js";

const config = { apiKey: "fixture-key", target: "eu", ttlMinutes: 10, autoStopInterval: 5 };
const spec = { name: "worker-1", snapshot: "fabric-linux", target: "eu", labels: { "fabric.lease": "lease-1" } };
const record = { ...spec, public: false, state: "started", id: "abc123" };
const endpoint = "https://app.daytona.io/api/sandbox/abc123";
const missing = () => Response.json({ message: "Sandbox with ID or name abc123 not found" }, { status: 404 });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("requires explicit credentials, target, hard expiry and an idle limit", () => {
  for (const patch of [{ apiKey: " " }, { target: "" }, { ttlMinutes: 0 }, { ttlMinutes: 1.5 }, { autoStopInterval: 0 }, { autoStopInterval: 11 }])
    expect(() => daytonaWorkerClient({ ...config, ...patch })).toThrow();
});

it("pins the target and snapshot, creates private ephemeral workers and validates handles", async () => {
  const create = vi.spyOn(Daytona.prototype, "create").mockResolvedValue(record as unknown as Sandbox);
  const get = vi.spyOn(Daytona.prototype, "get").mockResolvedValue(record as unknown as Sandbox);
  const client = daytonaWorkerClient(config);
  await expect(client.create({ ...spec, target: "us" })).rejects.toThrow();
  await expect(client.create({ ...spec, snapshot: "" })).rejects.toThrow();
  await expect(client.create(spec)).resolves.toMatchObject(record);
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(
    {
      name: spec.name,
      labels: spec.labels,
      snapshot: spec.snapshot,
      public: false,
      ephemeral: true,
      ttlMinutes: 10,
      autoStopInterval: 5
    },
    { timeout: 65 }
  );
  await expect(client.sandbox(record.id, spec.snapshot)).resolves.toBe(record);
  for (const patch of [{ id: "different" }, { target: "us" }, { public: true }, { state: "stopped" }, { snapshot: "other" }]) {
    get.mockResolvedValueOnce({ ...record, ...patch } as unknown as Sandbox);
    await expect(client.sandbox(record.id, spec.snapshot)).rejects.toThrow("scope");
  }
});

it("waits out a changed tombstone using only read requests on the immutable ID", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockResolvedValueOnce(Response.json({ id: record.id, name: "deleted", labels: {} }))
    .mockResolvedValueOnce(missing())
    .mockResolvedValueOnce(missing());
  vi.stubGlobal("fetch", fetch);
  const client = daytonaWorkerClient(config);
  await client.delete(record.id);
  await expect(client.get(record.id)).resolves.toBeNull();
  expect(fetch.mock.calls.map(([url, options]) => [url, options?.method])).toEqual([
    [endpoint, "DELETE"],
    [endpoint, "GET"],
    [endpoint, "GET"],
    [endpoint, "GET"]
  ]);
  for (const [, options] of fetch.mock.calls) {
    expect(options).toMatchObject({ headers: { authorization: "Bearer fixture-key" }, redirect: "error" });
  }
});

it("does not equate a toolbox error, another ID or an unknown reply with removal", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const client = daytonaWorkerClient(config);
  for (const message of ["Sandbox toolbox not found", "Sandbox with ID or name different not found", "Unknown route"]) {
    fetch.mockResolvedValueOnce(Response.json({ message }, { status: 404 }));
    await expect(client.get(record.id)).rejects.toThrow("404");
  }
  fetch.mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(Response.json({ ...record, id: "different" }));
  await expect(client.delete(record.id)).rejects.toThrow("identity");
});

it("bounds observation when the provider never finishes deleting", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(record));
  vi.stubGlobal("fetch", fetch);
  const removed = expect(daytonaWorkerClient(config).delete(record.id)).rejects.toThrow("not confirmed");
  await vi.runAllTimersAsync();
  await removed;
  expect(fetch.mock.calls.filter(([, opts]) => opts?.method === "DELETE")).toHaveLength(1);
  expect(fetch.mock.calls.filter(([, opts]) => opts?.method === "GET")).toHaveLength(20);
});

it("requests egress blocking and checks fresh state plus the SDK handle before attachment", async () => {
  const confirmed = { ...record, networkBlockAll: true };
  const create = vi.spyOn(Daytona.prototype, "create").mockResolvedValue(confirmed as unknown as Sandbox);
  const get = vi.spyOn(Daytona.prototype, "get").mockResolvedValue(confirmed as unknown as Sandbox);
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(confirmed));
  vi.stubGlobal("fetch", fetch);
  const client = daytonaWorkerClient({ ...config, networkBlockAll: true });
  expect((await client.create(spec)).networkBlockAll).toBeUndefined();
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ networkBlockAll: true }), { timeout: 65 });
  expect((await client.get(record.id))?.networkBlockAll).toBe(true);
  await expect(client.sandbox(record.id, spec.snapshot)).resolves.toBe(confirmed);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenLastCalledWith(endpoint, expect.objectContaining({ method: "GET" }));
  for (const networkBlockAll of [undefined, false]) {
    get.mockResolvedValueOnce({ ...record, networkBlockAll } as unknown as Sandbox);
    await expect(client.sandbox(record.id)).rejects.toThrow("network block");
  }
});

it("refuses unconfirmed network settings without losing ownership information or blocking cleanup", async () => {
  const get = vi.spyOn(Daytona.prototype, "get").mockRejectedValue(new Error("unexpected SDK attachment"));
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const client = daytonaWorkerClient({ ...config, networkBlockAll: true });
  for (const networkBlockAll of [undefined, false, "true", 1]) {
    fetch.mockImplementation(async () => Response.json({ ...record, networkBlockAll }));
    await expect(client.get(record.id)).resolves.toMatchObject(record);
    await expect(client.sandbox(record.id)).rejects.toThrow("network block");
  }
  expect(get).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(missing());
  await expect(client.delete(record.id)).resolves.toBeUndefined();
});
