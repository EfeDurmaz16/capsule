import { describe, expect, test, vi } from "vitest";
import { createHarnessSandboxPool, type HarnessSandboxRequest, type HarnessSandboxSession } from "./index.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function sandbox(id: string) {
  return { id, destroy: vi.fn(async () => {}), nativeProperty: "retained" };
}

describe("createHarnessSandboxPool", () => {
  test.each([0, -1, 1.1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])("rejects maxSessions %s", (maxSessions) => {
    expect(() => createHarnessSandboxPool({ maxSessions, create: async () => sandbox("a") })).toThrow(/positive/);
  });

  test("validates IDs and a cancelled request before reserving capacity", async () => {
    const create = vi.fn(async () => sandbox("a"));
    const pool = createHarnessSandboxPool({ maxSessions: 1, create });
    for (const sandboxId of ["", "../a", " tenant", "a/b", "a\n", "a".repeat(129)]) {
      await expect(pool.getSandboxSession({ sandboxId })).rejects.toThrow(/Invalid/);
      await expect(pool.release(sandboxId)).rejects.toThrow(/Invalid/);
    }
    await expect(pool.getSandboxSession({ sandboxId: "a", abortSignal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(create).not.toHaveBeenCalled();
  });

  test("reserves a pending slot, shares a session across lookups and preserves provider capabilities", async () => {
    const session = sandbox("a");
    const { resolve, promise } = deferred<typeof session>();
    const create = vi.fn(() => promise);
    const pool = createHarnessSandboxPool({ maxSessions: 1, create });
    const { getSandboxSession } = pool;
    const one = getSandboxSession({ sandboxId: "a" });
    const two = getSandboxSession({ sandboxId: "a" });
    await expect(getSandboxSession({ sandboxId: "b" })).rejects.toThrow(/capacity/);
    resolve(session);
    expect(await one).toBe(await two);
    expect((await getSandboxSession({ sandboxId: "a" })).nativeProperty).toBe("retained");
    expect(create).toHaveBeenCalledTimes(1);
    await Promise.all([pool.release("a"), pool.release("a"), pool.close()]);
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });

  test("one caller aborting does not interrupt another caller", async () => {
    const session = sandbox("a");
    const { resolve, promise } = deferred<typeof session>();
    const controller = new AbortController();
    const create = vi.fn((_request: HarnessSandboxRequest) => promise);
    const pool = createHarnessSandboxPool({ maxSessions: 1, create });
    const first = pool.getSandboxSession({ sandboxId: "a", abortSignal: controller.signal });
    const second = pool.getSandboxSession({ sandboxId: "a" });
    controller.abort(new Error("client disconnected"));
    await expect(first).rejects.toThrow(/disconnected/);
    expect(create.mock.calls[0]?.[0].abortSignal.aborted).toBe(false);
    resolve(session);
    await expect(second).resolves.toBe(session);
    await pool.close();
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });

  test("a missing session permits creation, a refused resume does not", async () => {
    const existing = sandbox("existing");
    const error = new Error("permission denied");
    const resume = vi.fn(async ({ sandboxId }: HarnessSandboxRequest) => {
      if (sandboxId === "refused") throw error;
      if (sandboxId === "existing") return existing;
      return undefined;
    });
    const create = vi.fn(async ({ sandboxId }: HarnessSandboxRequest) => sandbox(sandboxId));
    const pool = createHarnessSandboxPool({ maxSessions: 1, create, resume });
    await expect(pool.getSandboxSession({ sandboxId: "refused" })).rejects.toBe(error);
    await expect(pool.getSandboxSession({ sandboxId: "existing" })).resolves.toBe(existing);
    expect(create).not.toHaveBeenCalled();
    await pool.release("existing");
    expect(existing.destroy).toHaveBeenCalledTimes(1);
    await expect(pool.getSandboxSession({ sandboxId: "new" })).resolves.toMatchObject({ id: "new" });
    expect(create).toHaveBeenCalledTimes(1);
    await pool.close();
  });

  test("a provider rejection does not leak a reservation", async () => {
    const create = vi.fn(async () => sandbox("a")).mockRejectedValueOnce(new Error("unavailable"));
    const pool = createHarnessSandboxPool({ maxSessions: 1, create });
    await expect(pool.getSandboxSession({ sandboxId: "a" })).rejects.toThrow(/unavailable/);
    await expect(pool.getSandboxSession({ sandboxId: "a" })).resolves.toMatchObject({ id: "a" });
    await pool.close();
  });

  test("never returns or destroys another sandbox", async () => {
    const foreign = sandbox("other");
    for (const resume of [undefined, async () => foreign]) {
      const pool = createHarnessSandboxPool({ maxSessions: 1, resume, create: async () => foreign });
      await expect(pool.getSandboxSession({ sandboxId: "mine" })).rejects.toThrow(/mismatched/);
      await pool.close();
    }
    expect(foreign.destroy).not.toHaveBeenCalled();
  });

  test("never returns a cached session whose ID changed or destroys it under the previous ID", async () => {
    const session = sandbox("a");
    const pool = createHarnessSandboxPool({ maxSessions: 1, create: async () => session });
    await pool.getSandboxSession({ sandboxId: "a" });
    session.id = "other";
    await expect(pool.getSandboxSession({ sandboxId: "a" })).rejects.toThrow(/ID changed/);
    await expect(pool.release("a")).rejects.toThrow(/ID changed/);
    expect(session.destroy).not.toHaveBeenCalled();
  });

  test("closing during resume does not create a replacement", async () => {
    const pending = deferred<undefined>();
    const create = vi.fn(async () => sandbox("a"));
    const pool = createHarnessSandboxPool({ maxSessions: 1, resume: () => pending.promise, create });
    const lookup = pool.getSandboxSession({ sandboxId: "a" });
    await Promise.resolve();
    const closing = pool.close();
    pending.resolve(undefined);
    await expect(lookup).rejects.toMatchObject({ name: "AbortError" });
    await closing;
    expect(create).not.toHaveBeenCalled();
  });

  test("release aborts acquisition and destroys a late response before freeing its slot", async () => {
    const session = sandbox("a");
    const pending = deferred<HarnessSandboxSession>();
    const started = deferred<AbortSignal>();
    const pool = createHarnessSandboxPool({
      maxSessions: 1,
      create: ({ abortSignal }) => {
        started.resolve(abortSignal);
        return pending.promise;
      }
    });
    const lookup = pool.getSandboxSession({ sandboxId: "a" });
    const signal = await started.promise;
    const cleanup = pool.release("a");
    expect(signal.aborted).toBe(true);
    await expect(pool.getSandboxSession({ sandboxId: "a" })).rejects.toMatchObject({ name: "AbortError" });
    await expect(pool.getSandboxSession({ sandboxId: "b" })).rejects.toThrow(/capacity/);
    pending.resolve(session);
    await expect(lookup).rejects.toMatchObject({ name: "AbortError" });
    await cleanup;
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });

  test("failed cleanup holds its slot, closes other sessions and can be retried", async () => {
    const one = sandbox("a");
    const two = sandbox("b");
    const failure = new Error("still alive");
    one.destroy.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    const pool = createHarnessSandboxPool({ maxSessions: 2, create: async ({ sandboxId }) => (sandboxId === "a" ? one : two) });
    await Promise.all(["a", "b"].map((sandboxId) => pool.getSandboxSession({ sandboxId })));
    await expect(pool.release("a")).rejects.toBe(failure);
    await expect(pool.getSandboxSession({ sandboxId: "c" })).rejects.toThrow(/capacity/);
    await expect(pool.getSandboxSession({ sandboxId: "a" })).rejects.toMatchObject({ name: "AbortError" });
    await expect(pool.close()).rejects.toMatchObject({ errors: [failure] });
    expect(two.destroy).toHaveBeenCalledTimes(1);
    await pool.close();
    expect(one.destroy).toHaveBeenCalledTimes(3);
    expect(two.destroy).toHaveBeenCalledTimes(1);
    await expect(pool.getSandboxSession({ sandboxId: "c" })).rejects.toThrow(/closed/);
  });
});
