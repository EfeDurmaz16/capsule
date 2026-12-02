import { describe, expect, it, vi } from "vitest";
import { FlyClient, probeFlyMachine } from "./index.js";

describe("Fly machine read readiness", () => {
  it.each([
    [200, "m1", "ready"],
    [200, "other", "unknown"],
    [403, "", "denied"],
    [401, "", "denied"],
    [404, "", "unknown"],
    [503, "", "unknown"]
  ] as const)("maps %s with identity %s to %s", async (status, id, state) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ id }, { status }));
    const result = await probeFlyMachine(new FlyClient({ apiToken: "test", fetch }), "demo", "m1");
    expect(result).toEqual({ app: "demo", machineId: "m1", state, observedAt: expect.any(String) });
    expect(Number.isFinite(Date.parse(result.observedAt))).toBe(true);
    expect(fetch).toHaveBeenCalledWith("https://api.machines.dev/v1/apps/demo/machines/m1", expect.objectContaining({ method: "GET" }));
  });

  it("skips the request for an expired credential", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect((await probeFlyMachine(new FlyClient({ apiToken: "test", fetch }), "demo", "m1", new Date(0))).state).toBe("expired");
    expect(fetch).not.toHaveBeenCalled();
  });
});
