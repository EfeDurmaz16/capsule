import { expect, test, vi } from "vitest";
import { createHandProvider, daytona, HandProviderError, local, vercel } from "./fleet.js";

test.each([local, daytona, vercel])("owns a single size and never lists provider internals", async (factory) => {
  const destroy = vi.fn(async () => {});
  const create = vi.fn(async ({ sandboxId }: { sandboxId: string }) => ({ id: sandboxId, secret: "private", destroy }));
  const provider = factory({ capacity: 1, costMicros: 17, create });
  const hands = createHandProvider({ provider, size: "large", nanoUsdPerHour: 125 });
  await expect(hands.start("default")).rejects.toMatchObject({ code: "unavailable" });
  await expect(hands.stop("foreign")).rejects.toMatchObject({ code: "unknown" });
  expect(create).not.toHaveBeenCalled();
  const first = hands.start("large");
  await expect(hands.start("large")).rejects.toMatchObject({ code: "exhausted", limit: 1 });
  const hand = await first;
  expect(hand).toEqual({ id: expect.any(String), size: "large", started_ms: expect.any(Number), state: "running", nano_usd_per_hour: 125 });
  expect(await hands.list()).toEqual([hand]);
  expect(hands.session(hand.id).secret).toBe("private");
  const stopping = hands.stop(hand.id);
  expect(() => hands.session(hand.id)).toThrow(HandProviderError);
  await stopping;
  expect(await hands.list()).toEqual([]);
  expect(destroy).toHaveBeenCalledTimes(1);
  const second = await hands.start("large");
  expect(second.id).not.toEqual(hand.id);
  await hands.close();
  expect(destroy).toHaveBeenCalledTimes(2);
  await expect(hands.start("large")).rejects.toMatchObject({ code: "unavailable" });
});

test("ambiguous creates retain capacity until stop confirms cleanup by ID", async () => {
  const reconcile = vi.fn(async (_id: string) => true).mockResolvedValueOnce(false);
  const provider = local({
    capacity: 1,
    create: async () => {
      throw new Error("provider secret");
    },
    reconcile
  });
  const hands = createHandProvider({ provider, size: "default", nanoUsdPerHour: 0 });
  const attempt = hands.start("default");
  await expect(attempt).rejects.toMatchObject({ code: "uncertain", message: "Hand provider: uncertain" });
  const [lost] = await hands.list();
  await expect(attempt).rejects.toMatchObject({ handId: lost.id });
  expect(lost.state).toBe("lost");
  expect(() => hands.session(lost.id)).toThrow(HandProviderError);
  await expect(hands.stop(lost.id)).rejects.toMatchObject({ code: "uncertain" });
  await expect(hands.start("default")).rejects.toMatchObject({ code: "exhausted" });
  await hands.stop(lost.id);
  expect(reconcile.mock.calls).toEqual([[lost.id], [lost.id]]);
  expect(await hands.list()).toEqual([]);
  await hands.close();
});

test("failed close only retains uncertain entries and rejects new sessions", async () => {
  const destroy = vi.fn(async () => {}).mockRejectedValueOnce(new Error("provider secret"));
  const provider = local({ capacity: 2, create: async ({ sandboxId }) => ({ id: sandboxId, destroy }) });
  const hands = createHandProvider({ provider, size: "default", nanoUsdPerHour: 0 });
  const { id } = await hands.start("default");
  await hands.start("default");
  await expect(hands.close()).rejects.toMatchObject({ code: "uncertain", message: "Hand provider: uncertain" });
  expect(await hands.list()).toEqual([expect.objectContaining({ id, state: "lost" })]);
  expect(() => hands.session(id)).toThrow(HandProviderError);
  await expect(hands.start("default")).rejects.toMatchObject({ code: "unavailable" });
  await hands.close();
  expect(await hands.list()).toEqual([]);
  expect(destroy).toHaveBeenCalledTimes(3);
});

test("closing during creation cannot resurrect a lease", async () => {
  const destroy = vi.fn(async () => {});
  let ready!: () => void;
  const pending = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const provider = local({
    capacity: 1,
    async create({ sandboxId }) {
      ready();
      return { id: sandboxId, destroy };
    }
  });
  const hands = createHandProvider({ provider, size: "default", nanoUsdPerHour: 0 });
  const starting = hands.start("default");
  await pending;
  const closing = hands.close();
  await expect(starting).rejects.toMatchObject({ code: "uncertain" });
  await closing;
  expect(await hands.list()).toEqual([]);
  expect(destroy).toHaveBeenCalledTimes(1);
});

test("a broken provider handle is fenced even after its identity becomes readable again", async () => {
  let broken = false;
  const provider = local({
    capacity: 1,
    async create({ sandboxId }) {
      return {
        get id() {
          if (broken) throw new Error("provider secret");
          return sandboxId;
        },
        async destroy() {}
      };
    }
  });
  const hands = createHandProvider({ provider, size: "default", nanoUsdPerHour: 0 });
  const { id } = await hands.start("default");
  broken = true;
  expect(() => hands.session(id)).toThrow("Hand provider: uncertain");
  broken = false;
  expect(() => hands.session(id)).toThrow(HandProviderError);
  expect(await hands.list()).toEqual([expect.objectContaining({ id, state: "lost" })]);
  await hands.close();
});
