import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { daytonaWorkerPool, type DaytonaWorkerClient, type DaytonaWorkerRecord } from "./daytona-worker-pool.js";

const request = { lease: "job-1:attempt-1", target: "eu", snapshot: "fabric-1234", requestedAtMs: 10, ttlMs: 1000 };

function fixture(onTestFinished: (cleanup: () => void) => void) {
  const root = mkdtempSync(join(tmpdir(), "capsule-daytona-"));
  const statePath = join(root, "worker.sqlite");
  const workers = new Map<string, DaytonaWorkerRecord>();
  let time = 20;
  const client = {
    create: vi.fn<DaytonaWorkerClient["create"]>(async ({ name, labels }) => {
      const record = { name, labels, id: "immutable-1", state: "started" };
      workers.set(record.id, record);
      return record;
    }),
    get: vi.fn<DaytonaWorkerClient["get"]>(async (id) => workers.get(id) ?? null),
    list: vi.fn<DaytonaWorkerClient["list"]>(async () => Array.from(workers.values())),
    delete: vi.fn<DaytonaWorkerClient["delete"]>(async (id) => {
      workers.delete(id);
    })
  };
  const pools: ReturnType<typeof daytonaWorkerPool>[] = [];
  const open = (owner = "owner-1") => {
    const pool = daytonaWorkerPool({ owner, statePath, client, now: () => time });
    pools.push(pool);
    return pool;
  };
  onTestFinished(() => {
    for (const p of pools) p.close();
    rmSync(root, { force: true, recursive: true });
  });
  return {
    client,
    workers,
    open,
    pool: open(),
    expire: () => {
      time = request.requestedAtMs + request.ttlMs;
    }
  };
}

it("recovers a lost create reply, then reopens by immutable ID without allocating again", async ({ onTestFinished }) => {
  const { client, pool, open } = fixture(onTestFinished);
  const create = client.create.getMockImplementation()!;
  client.create.mockImplementationOnce(async (spec) => {
    await create(spec);
    throw new Error("lost response");
  });
  const first = await pool.ensure(request);
  expect(client.create).toHaveBeenCalledWith(expect.objectContaining({ target: "eu", snapshot: "fabric-1234" }));
  expect(client.list).toHaveBeenCalledWith(first.labels);
  pool.close();
  const next = open();
  expect(await next.ensure(request)).toEqual(first);
  expect(client.create).toHaveBeenCalledTimes(1);
  expect(client.list).toHaveBeenCalledTimes(1);
  expect(client.get).toHaveBeenCalledWith(first.id);
  expect(await next.release(request)).toEqual({ id: first.id, status: "absent" });
  expect(await next.release(request)).toEqual({ id: first.id, status: "absent" });
  expect(client.delete).toHaveBeenCalledTimes(1);
  await expect(next.ensure(request)).rejects.toThrow("draining");
});

it("never replays an ambiguous create or treats an empty list as proof of deletion", async ({ onTestFinished }) => {
  const { client, pool, open } = fixture(onTestFinished);
  client.create.mockRejectedValueOnce(new Error("timeout"));
  await expect(pool.ensure(request)).rejects.toThrow("exactly one");
  await expect(open().ensure(request)).rejects.toThrow("exactly one");
  await expect(pool.observe(request)).rejects.toThrow("exactly one");
  await expect(pool.release(request)).rejects.toThrow("exactly one");
  expect(client.create).toHaveBeenCalledTimes(1);
  expect(client.delete).not.toHaveBeenCalled();
});

it("refuses two matching records even when both have the lease labels", async ({ onTestFinished }) => {
  const { client, pool, workers } = fixture(onTestFinished);
  client.create.mockImplementationOnce(async ({ name, labels }) => {
    for (const id of ["id-a", "id-b"]) workers.set(id, { name, labels, id, state: "started" });
    throw new Error("timeout");
  });
  await expect(pool.ensure(request)).rejects.toThrow("exactly one");
  await expect(pool.release(request)).rejects.toThrow("exactly one");
  expect(client.delete).not.toHaveBeenCalled();
});

it("rejects changes to the owner, target, snapshot or lease times", async ({ onTestFinished }) => {
  const { client, pool, open } = fixture(onTestFinished);
  await pool.ensure(request);
  await expect(open("different").release(request)).rejects.toThrow("matching");
  for (const changes of [{ target: "us" }, { snapshot: "other" }, { ttlMs: 2000 }, { requestedAtMs: 11 }]) {
    await expect(pool.ensure({ ...request, ...changes })).rejects.toThrow("matching");
  }
  expect(client.create).toHaveBeenCalledTimes(1);
  expect(client.delete).not.toHaveBeenCalled();
});

it("never deletes a record with changed ID, name or claim", async ({ onTestFinished }) => {
  const { client, pool } = fixture(onTestFinished);
  const first = await pool.ensure(request);
  for (const changes of [{ id: "wrong" }, { name: "other" }, { labels: { ...first.labels, "capsule.worker-lease": "foreign" } }]) {
    client.get.mockResolvedValueOnce({ ...first, ...changes });
    await expect(pool.release(request)).rejects.toThrow("ownership");
  }
  expect(client.delete).not.toHaveBeenCalled();
});

it("requires a direct absence observation even if DELETE succeeded", async ({ onTestFinished }) => {
  const { client, pool, workers } = fixture(onTestFinished);
  const first = await pool.ensure(request);
  for (const state of ["paused", "stopped", "archived", "stopping", "destroying"]) {
    workers.set(first.id, { ...first, state });
    expect(await pool.observe(request)).toEqual({ id: first.id, status: "present", state });
    await expect(pool.ensure(request)).rejects.toThrow("not running");
  }
  client.delete.mockResolvedValueOnce(undefined);
  expect(await pool.release(request)).toEqual({ id: first.id, status: "present", state: "destroying" });
  client.get.mockRejectedValueOnce(new Error("toolbox 404"));
  await expect(pool.observe(request)).rejects.toThrow("toolbox 404");
  workers.set(first.id, { ...first, state: "destroyed" });
  expect(await pool.observe(request)).toEqual({ id: first.id, status: "absent" });
});

it("denies expired launches while retaining cleanup rights after a lost delete reply", async ({ onTestFinished }) => {
  const { pool, client, workers, expire } = fixture(onTestFinished);
  const { id } = await pool.ensure(request);
  expire();
  await expect(pool.ensure(request)).rejects.toThrow("time window");
  client.delete.mockImplementationOnce(async () => {
    workers.delete(id);
    throw new Error("lost reply");
  });
  expect(await pool.release(request)).toEqual({ id, status: "absent" });
});

it("allows only one sender when a second pool opens during the initial create", async ({ onTestFinished }) => {
  const { pool, client, open } = fixture(onTestFinished);
  const create = client.create.getMockImplementation()!;
  let unblock!: () => void;
  const paused = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  client.create.mockImplementationOnce(async (spec) => {
    await paused;
    return create(spec);
  });
  const initial = pool.ensure(request);
  await vi.waitFor(() => expect(client.create).toHaveBeenCalledTimes(1));
  const second = open();
  await expect(second.ensure(request)).rejects.toThrow("exactly one");
  unblock();
  expect(await initial).toEqual(await second.ensure(request));
  expect(client.create).toHaveBeenCalledTimes(1);
});

it("does not reissue a worker after seeing an authoritative deletion", async ({ onTestFinished }) => {
  const { pool, client, open } = fixture(onTestFinished);
  const { id } = await pool.ensure(request);
  client.get.mockResolvedValueOnce(null);
  expect(await pool.observe(request)).toEqual({ id, status: "absent" });
  await expect(open().ensure(request)).rejects.toThrow("draining");
  expect(client.create).toHaveBeenCalledTimes(1);
});
