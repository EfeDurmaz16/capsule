import { expect, test, vi } from "vitest";
import { Capsule, selectHealthyProvider, type ProviderHealthSample } from "./index.js";

const policy = { required: ["job.run"], nowMs: 1000, maxAgeMs: 200, maxStartupMs: 50 } as const;
const good = { observedAtMs: 900, startupMs: 40 };
const next = { observedAtMs: 950, startupMs: 50 };
const failed = { observedAtMs: 960, startupMs: null };
function target(id: string, samples: ProviderHealthSample[] = [good, next], emulated = false) {
  const run = vi.fn(async () => ({ id: "job", provider: id, status: "running" as const }));
  const capsule = new Capsule({
    adapter: {
      name: id,
      provider: id,
      capabilities: {
        job: {
          run: "native",
          status: "unsupported",
          cancel: "unsupported",
          logs: "unsupported",
          artifacts: "unsupported",
          timeout: "unsupported",
          env: "unsupported"
        }
      },
      evidence: emulated ? "provider-http" : undefined,
      job: { run }
    }
  });
  return { id, capsule, samples, run };
}

test("one failure removes the preferred target, two new successes restore preference", () => {
  const first = target("west");
  const second = target("east");
  const choose = () => selectHealthyProvider([first, second], policy).selected;
  expect(choose()).toBe("west");
  first.samples = [next, failed];
  expect(choose()).toBe("east");
  first.samples = [failed, { ...good, observedAtMs: 970 }];
  expect(choose()).toBe("east");
  expect(choose()).toBe("east");
  first.samples = [first.samples[1], { ...good, observedAtMs: 980 }];
  expect(choose()).toBe("west");
  expect(first.run).not.toHaveBeenCalled();
  expect(second.run).not.toHaveBeenCalled();
});

test("unusable observations fail closed and decisions contain only aliases and reasons", () => {
  const targets = [
    target("empty", []),
    target("old", [{ ...good, observedAtMs: 799 }]),
    target("future", [good, { ...next, observedAtMs: 1001 }]),
    target("slow", [good, { ...next, startupMs: 51 }]),
    target("down", [failed]),
    target("repeated", [good, good]),
    target("reversed", [next, good]),
    target("malformed", [good, { ...next, startupMs: NaN }]),
    target("expired-first", [{ ...good, observedAtMs: 799 }, next]),
    target("emulated", [good, next], true)
  ];
  const reasons = ["unknown", "stale", "unknown", "slow", "failed", "confirming", "confirming", "unknown", "confirming", "missing-capability"];
  expect(selectHealthyProvider(targets, policy)).toEqual({ selected: null, targets: targets.map(({ id }, i) => ({ id, reason: reasons[i] })) });
  expect(selectHealthyProvider([target("west")], { ...policy, required: ["job.run", "job.logs"] }).selected).toBeNull();
});

test("rejects invalid limits, ambiguous aliases and oversized windows", () => {
  const t = target("west");
  for (const targets of [[], [t, t], [target("bad alias")], [target("a", [good, next, failed])], Array.from({ length: 65 }, (_, i) => target(String(i)))]) {
    expect(() => selectHealthyProvider(targets, policy)).toThrow();
  }
  for (const invalid of [{ required: [] }, { required: Array<"job.run">(1) }, { nowMs: NaN }, { maxAgeMs: 0 }, { maxStartupMs: -1 }]) {
    expect(() => selectHealthyProvider([t], { ...policy, ...invalid })).toThrow();
  }
});

test("a lost job response cannot trigger a second adapter call", async () => {
  const targets = [target("west", [failed]), target("east"), target("north")];
  const { selected } = selectHealthyProvider(targets, policy);
  const chosen = targets.find((t) => t.id === selected);
  if (!chosen) throw new Error("expected a route");
  chosen.run.mockRejectedValueOnce(new Error("response lost"));
  await expect(chosen.capsule.job.run({ image: "test", idempotencyKey: "job-one" })).rejects.toThrow("response lost");
  expect(targets.map((t) => t.run.mock.calls.length)).toEqual([0, 1, 0]);
});
