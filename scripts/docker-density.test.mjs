import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { options, measure, sample, sweep } from "../benchmarks/docker-density.mjs";

const hash = createHash("sha256")
  .update(Buffer.alloc(4 * 1024 * 1024))
  .digest("hex");
const valid = { exitCode: 0, stdout: "3\n" + hash + "  -\n14\n1234\n" };
const signal = new AbortController().signal;
const id = "a".repeat(64);

test("requires explicit, bounded concurrency and repetitions", () => {
  assert.deepEqual(options(["--workers", "10"]), { workers: 10, rounds: 3 });
  for (const args of [[], ["--workers", "11"], ["--workers", "0"], ["--workers", "1", "--rounds", "21"], ["--workers", "1", "--rounds", "1.5"]]) {
    assert.throws(() => options(args));
  }
});

test("only accepts successful, digest verified measurements with monotonic CPU counters", () => {
  assert.deepEqual(sample(valid), { cpuUs: 11, peakBytes: 1234 });
  assert.throws(() => sample({ ...valid, exitCode: 1 }));
  for (const stdout of [
    valid.stdout.replace(hash, "bad"),
    valid.stdout.replace("14\n", "1\n"),
    valid.stdout.replace("1234", ""),
    valid.stdout + "unexpected"
  ]) {
    assert.throws(() => sample({ ...valid, stdout }));
  }
});

test("each round overlaps workers and measures only completed work", async () => {
  let active = 0;
  let peak = 0;
  let destroyed = 0;
  const sandbox = {
    create: async () => ({
      exec: async () => {
        peak = Math.max(++active, peak);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return valid;
      },
      destroy: async () => {
        destroyed++;
      }
    })
  };
  const report = await measure({ workers: 2, rounds: 3 }, { sandbox }, async () => "", signal);
  assert.equal(peak, 2);
  assert.equal(destroyed, 2);
  assert.equal(report.execMs.count, 6);
  assert.equal(report.cpuUs, 66);
  assert.equal(report.maxWorkerPeakBytes, 1234);
  assert.equal(report.completedPerSecond, 6000 / report.elapsedMs);
  assert.deepEqual(report.errors, []);
  assert.equal(report.cleanup.verified, true);
});

test("partial create waits for siblings, destroys known boxes and sweeps an unacknowledged create", async () => {
  const calls = [];
  const sandbox = {
    create: async ({ name }) => {
      if (name.endsWith("-0")) throw Object.assign(new Error(), { name: "UnknownOutcomeError" });
      await new Promise((resolve) => setImmediate(resolve));
      return { destroy: async () => calls.push("destroy") };
    }
  };
  const report = await measure(
    { workers: 2, rounds: 3 },
    { sandbox },
    async (args) => {
      calls.push(args);
      return calls.length === 2 ? id : "";
    },
    signal
  );
  const list = ["ps", "-aq", "--no-trunc", "--filter", "label=capsule.benchmark.density=" + report.runId];
  assert.deepEqual(calls, ["destroy", list, ["rm", "-f", id], list]);
  assert.equal(report.execMs.count, 0);
  assert.equal(report.errors[0].stage, "create");
  assert.deepEqual(report.cleanup, { verified: false, reaped: 1 });
});

test("failed exec, destroy and verification are all visible", async () => {
  const sandbox = {
    create: async () => ({
      exec: async () => ({ ...valid, exitCode: 137 }),
      destroy() {
        throw new Error();
      }
    })
  };
  const report = await measure(
    { workers: 1, rounds: 3 },
    { sandbox },
    async () => {
      throw new Error();
    },
    signal
  );
  assert.deepEqual(
    report.errors.map((e) => e.stage),
    ["exec", "destroy", "sweep"]
  );
  assert.equal(report.cleanup.verified, false);
  assert.equal(report.execMs.p95, null);
});

test("do not remove malformed IDs or accept a nonempty final scan", async () => {
  for (const value of ["--all", id.slice(0, 12)]) {
    let calls = 0;
    await assert.rejects(
      sweep(async () => {
        calls++;
        return value;
      }, "run"),
      /Invalid Docker ID/
    );
    assert.equal(calls, 1);
  }
  await assert.rejects(
    sweep(async () => id, "run"),
    /Residual/
  );
});

test("interruption after creation skips execution and still verifies cleanup", async () => {
  const controller = new AbortController();
  let destroyed = false;
  const sandbox = {
    create: async () => {
      controller.abort();
      return {
        destroy: async () => {
          destroyed = true;
        }
      };
    }
  };
  const report = await measure({ workers: 1, rounds: 1 }, { sandbox }, async () => "", controller.signal);
  assert.equal(destroyed, true);
  assert.equal(report.cleanup.verified, true);
  assert.deepEqual(report.errors, [{ stage: "interrupt" }]);
  assert.equal(report.execMs.count, 0);
});
