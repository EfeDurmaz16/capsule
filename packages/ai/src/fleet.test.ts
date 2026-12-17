import { describe, expect, test, vi } from "vitest";
import { daytona, local, vercel, type FleetOptions } from "./fleet.js";
import { type HarnessSandboxRequest } from "./harness-pool.js";

const createSession = async ({ sandboxId }: HarnessSandboxRequest) => ({ id: sandboxId, native: 42, destroy: vi.fn(async () => {}) });

describe("fleet providers", () => {
  test.each([local, vercel, daytona])("retains provider identity and lifecycle through a detached resolver", async (factory) => {
    const create = vi.fn(createSession);
    const capabilities = ["linux", "node:24"];
    const pool = factory({ capacity: 1, capabilities, costMicros: 25, create });
    capabilities.length = 0;
    expect(pool.name).toBe(factory.name);
    expect(pool.costMicros).toBe(25);
    expect(Object.isFrozen(pool)).toBe(true);
    expect(Object.isFrozen(pool.capabilities)).toBe(true);
    expect(pool.capabilities).toEqual(["linux", "node:24"]);
    expect(create).not.toHaveBeenCalled();
    const { getSandboxSession, release, close } = pool;
    const [first, second] = await Promise.all([getSandboxSession({ sandboxId: "session" }), getSandboxSession({ sandboxId: "session" })]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);
    expect(first.native).toBe(42);
    await expect(getSandboxSession({ sandboxId: "extra" })).rejects.toThrow(/capacity/);
    await release("session");
    expect(first.destroy).toHaveBeenCalledTimes(1);
    const extra = await getSandboxSession({ sandboxId: "extra" });
    await close();
    expect(extra.destroy).toHaveBeenCalledTimes(1);
    await expect(getSandboxSession({ sandboxId: "session" })).rejects.toThrow(/closed/);
  });

  test("cost estimates default only for local allocations", () => {
    const opts = { capacity: 1, create: createSession };
    expect(local(opts).costMicros).toBe(0);
    for (const factory of [vercel, daytona]) {
      expect(() => factory(opts as FleetOptions<Awaited<ReturnType<typeof createSession>>>)).toThrow(/costMicros/);
      expect(factory({ ...opts, costMicros: 0 }).costMicros).toBe(0);
    }
    for (const costMicros of [-1, 1.2, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => local({ ...opts, costMicros })).toThrow(/costMicros/);
    }
  });

  test("invalid provider configuration fails before a billable create", () => {
    const create = vi.fn(createSession);
    for (const capabilities of [[""], ["linux", "linux"], ["us west"], ["../"], new Array<string>(1)]) {
      expect(() => local({ capacity: 1, create, capabilities })).toThrow(/capabilities/);
    }
    for (const capacity of [-1, 0, 1.2, Infinity, NaN]) expect(() => local({ capacity, create })).toThrow(/positive/);
    expect(() => local({ capacity: 1, create: undefined as never })).toThrow(/callbacks/);
    expect(() => local({ capacity: 1, create, resume: false as never })).toThrow(/callbacks/);
    expect(create).not.toHaveBeenCalled();
  });

  test("an ambiguous create holds one slot until the owner confirms cleanup", async () => {
    const failure = new Error("lost create response");
    const create = vi.fn(createSession).mockRejectedValueOnce(failure);
    const reconcile = vi.fn(async (_id: string) => true).mockResolvedValueOnce(false);
    const pool = daytona({ capacity: 1, costMicros: 20, create, reconcile });
    const id = "unconfirmed";
    for (let i = 0; i < 2; i++) await expect(pool.getSandboxSession({ sandboxId: id })).rejects.toBe(failure);
    expect(create).toHaveBeenCalledTimes(1);
    await expect(pool.release(id)).rejects.toThrow(/Unconfirmed/);
    await expect(pool.getSandboxSession({ sandboxId: "replacement" })).rejects.toThrow(/capacity/);
    await Promise.all([pool.release(id), pool.release(id)]);
    expect(reconcile.mock.calls).toEqual([[id], [id]]);
    const replacement = await pool.getSandboxSession({ sandboxId: "replacement" });
    await pool.close();
    expect(replacement.destroy).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  test("a wrong create ID never authorizes destroying that resource or silently closing", async () => {
    const foreign = await createSession({ sandboxId: "foreign", abortSignal: new AbortController().signal });
    const pool = vercel({ capacity: 1, costMicros: 0, create: async () => foreign });
    await expect(pool.getSandboxSession({ sandboxId: "owned" })).rejects.toThrow(/Invalid/);
    await expect(pool.release("owned")).rejects.toThrow(/Unconfirmed/);
    await expect(pool.close()).rejects.toThrow(/cleanup failed/);
    expect(foreign.destroy).not.toHaveBeenCalled();
  });

  test("close during create aborts the shared attempt and requires reconciliation", async () => {
    let started!: () => void;
    const creating = new Promise<void>((resolve) => {
      started = resolve;
    });
    const reconcile = vi.fn(async () => true).mockRejectedValueOnce(new Error("unknown"));
    const pool = local({
      capacity: 1,
      reconcile,
      create: ({ abortSignal }) =>
        new Promise<never>((_, reject) => {
          abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
          started();
        })
    });
    const pending = expect(pool.getSandboxSession({ sandboxId: "starting" })).rejects.toMatchObject({ name: "AbortError" });
    await creating;
    await expect(pool.close()).rejects.toThrow(/cleanup failed/);
    await pending;
    await pool.close();
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  test("a failed resume never provisions and the next verified lookup can proceed", async () => {
    const create = vi.fn(createSession);
    const resume = vi.fn(createSession).mockRejectedValueOnce(new Error("denied"));
    const reconcile = vi.fn(async () => false);
    const pool = vercel({ capacity: 1, costMicros: 50, create, resume, reconcile });
    await expect(pool.getSandboxSession({ sandboxId: "owned" })).rejects.toThrow("denied");
    await pool.release("owned");
    expect(reconcile).not.toHaveBeenCalled();
    const session = await pool.getSandboxSession({ sandboxId: "owned" });
    expect(create).not.toHaveBeenCalled();
    await pool.close();
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });
});
