// Exercises the real runDocker child-process plumbing against a fake `docker` executable placed first
// on PATH. No Docker daemon is used.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Capsule, CaptureLimitError, defaultCaptureBounds, MemoryReceiptStore, UnknownOutcomeError } from "@capsule-sdk/core";
import { runDocker, type RunDockerOptions } from "./docker-cli.js";
import { docker } from "./index.js";

let binDir: string;
let originalPath: string | undefined;

function fakeDocker(script: string): void {
  const path = join(binDir, "docker");
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeAll(() => {
  binDir = mkdtempSync(join(tmpdir(), "capsule-fake-docker-"));
  originalPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${originalPath ?? ""}`;
});

afterAll(() => {
  process.env.PATH = originalPath;
  rmSync(binDir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("runDocker", () => {
  it("SB-08: writes input to stdin and closes it so the command sees EOF", async () => {
    fakeDocker("cat");
    await expect(runDocker(["exec", "-i", "c", "cat"], { input: "hello\n", timeoutMs: 5_000 })).resolves.toMatchObject({ exitCode: 0, stdout: "hello\n" });
    await expect(runDocker(["exec", "-i", "c", "cat"], { input: "", timeoutMs: 5_000 })).resolves.toMatchObject({ exitCode: 0, stdout: "" });
  });

  it("GAP-01: a timeout kills the local CLI and marks the result as timed out", async () => {
    fakeDocker("sleep 5");
    const started = Date.now();
    const result = await runDocker(["run", "image"], { timeoutMs: 100 });
    expect(result).toMatchObject({ exitCode: 124, timedOut: true });
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("an abort kills the local CLI at once and rejects with the abort reason", async () => {
    fakeDocker('echo $$ > "$0.pid"; exec sleep 30');
    const controller = new AbortController();
    const running = runDocker(["exec", "c", "sleep", "30"], { timeoutMs: 60_000, signal: controller.signal });
    // The shell creates the file before it writes the pid, so wait for a whole number, not the file.
    const pidFile = join(binDir, "docker.pid");
    const readPid = () => (existsSync(pidFile) ? Number.parseInt(readFileSync(pidFile, "utf8"), 10) : Number.NaN);
    for (let tries = 0; tries < 500 && !(readPid() > 0); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    const pid = readPid();
    expect(pid).toBeGreaterThan(0);
    const aborted = Date.now();
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
    // The rejection comes as the kill is sent; give the process a moment to be reaped.
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let tries = 0; tries < 500 && alive(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(alive()).toBe(false);
    expect(Date.now() - aborted).toBeLessThan(4_000);
    rmSync(pidFile, { force: true });
  });

  it("a detached client leads a process group of its own; without the option it stays in the caller's", async () => {
    // The fake prints its pid and its process group id.
    fakeDocker('echo "$$ $(ps -o pgid= -p $$)"');
    const ours = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim());
    const group = async (options: RunDockerOptions) => {
      const result = await runDocker(["create", "image"], { timeoutMs: 10_000, ...options });
      expect(result.exitCode).toBe(0);
      const [pid = Number.NaN, pgid = Number.NaN] = result.stdout.trim().split(/\s+/).map(Number);
      return { pid, pgid };
    };
    const detached = await group({ detached: true });
    expect(detached.pgid).toBe(detached.pid);
    expect(detached.pgid).not.toBe(ours);
    expect((await group({})).pgid).toBe(ours);
  });

  it("GAP-01: a command that exits 124 by itself is not a timeout", async () => {
    fakeDocker("exit 124");
    const result = await runDocker(["run", "image"], { timeoutMs: 5_000 });
    expect(result.exitCode).toBe(124);
    expect(result.timedOut).toBeUndefined();
  });

  it("PERF-10: decodes output as the unbounded capture did, keeping a leading BOM and split characters", async () => {
    // A UTF-8 BOM, then a 4-byte character written in two separate writes so it can arrive split.
    fakeDocker("printf '\\357\\273\\277bom '; printf '\\360\\237'; sleep 0.05; printf '\\230\\200 end'");
    const bounds = { ...defaultCaptureBounds, deadlineMs: Number.MAX_SAFE_INTEGER };
    const bounded = await runDocker(["exec", "c", "emit"], { timeoutMs: 5_000, outputBounds: { stdout: bounds, stderr: bounds } });
    const unbounded = await runDocker(["exec", "c", "emit"], { timeoutMs: 5_000 });
    expect(bounded.stdout).toBe("\ufeffbom \ud83d\ude00 end");
    expect(unbounded.stdout).toBe(bounded.stdout);
  });

  it("PERF-10: caps captured output while draining the rest so the command completes", async () => {
    fakeDocker("head -c 3145728 /dev/zero | tr '\\000' a; echo done >&2");
    const bounds = { ...defaultCaptureBounds, maxBytes: 1024, deadlineMs: Number.MAX_SAFE_INTEGER };
    const result = await runDocker(["exec", "c", "big"], { timeoutMs: 10_000, outputBounds: { stdout: bounds, stderr: bounds } });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("a".repeat(1024));
    expect(result.stderr).toBe("done\n");
    expect(result.truncation).toEqual({
      stdout: { truncated: true, reason: "bytes", capturedBytes: 1024, limit: 1024 },
      stderr: { truncated: false, capturedBytes: 5 }
    });
  });

  it("PERF-10: never splits a multibyte character at the cap", async () => {
    fakeDocker("printf 'ééé'");
    const bounds = { ...defaultCaptureBounds, maxBytes: 3, deadlineMs: Number.MAX_SAFE_INTEGER };
    const result = await runDocker(["exec", "c", "x"], { timeoutMs: 5_000, outputBounds: { stdout: bounds, stderr: bounds } });
    expect(result.stdout).toBe("é");
    expect(result.truncation?.stdout).toMatchObject({ truncated: true, capturedBytes: 2 });
  });

  it("PERF-10: a cap straddling separate UTF-8 writes counts only complete characters", async () => {
    fakeDocker("printf 'ab\\360\\237'; printf 'cd\\303\\251' >&2; sleep 0.05; printf '\\230\\200end'");
    const bounds = { ...defaultCaptureBounds, maxBytes: 4, deadlineMs: Number.MAX_SAFE_INTEGER };
    const result = await runDocker(["exec", "c", "x"], { timeoutMs: 5_000, outputBounds: { stdout: bounds, stderr: bounds } });
    expect(result.stdout).toBe("ab");
    expect(result.stderr).toBe("cdé");
    expect(result.truncation).toEqual({
      stdout: { truncated: true, capturedBytes: 2, limit: 4, reason: "bytes" },
      stderr: { truncated: false, capturedBytes: 4 }
    });
  });

  it("PERF-10: overflow error rejects with CaptureLimitError after the command exits", async () => {
    fakeDocker("printf 'abcdef'");
    const bounds = { ...defaultCaptureBounds, maxBytes: 2, deadlineMs: Number.MAX_SAFE_INTEGER, overflow: "error" as const };
    await expect(runDocker(["exec", "c", "x"], { timeoutMs: 5_000, outputBounds: { stdout: bounds, stderr: bounds } })).rejects.toBeInstanceOf(
      CaptureLimitError
    );
  });
  it("PERF-10: a timeout wins over a capture-limit error, so the caller learns the process may still run", async () => {
    fakeDocker("printf 'a\\360'; sleep 0.05; printf '\\237\\230\\200'; sleep 5");
    const bounds = { ...defaultCaptureBounds, maxBytes: 2, overflow: "error" as const, deadlineMs: Number.MAX_SAFE_INTEGER };
    const result = await runDocker(["exec", "c", "x"], { timeoutMs: 300, outputBounds: { stdout: bounds, stderr: bounds } });
    expect(result).toMatchObject({ exitCode: 124, timedOut: true, timeoutNote: "Command timed out after 300ms" });
    expect(result.captureLimit).toBeInstanceOf(CaptureLimitError);
    expect(result.stdout).toBe("a");
    expect(result.truncation?.stdout).toEqual({ truncated: true, capturedBytes: 1, reason: "bytes", limit: 2 });
    expect(result.captureLimit?.truncation).toEqual(result.truncation?.stdout);

    // Through the adapter the same run is an unknown outcome, not a capture-limit error.
    const adapter = docker({
      checkAvailable: async () => true,
      runner: (args, options) =>
        args[0] === "exec" ? runDocker(args, options) : Promise.resolve({ exitCode: 0, stdout: args[0] === "create" ? "box-1\n" : "", stderr: "" })
    });
    const box = await new Capsule({ adapter }).sandbox.create({});
    const error = await box.exec({ command: "x", timeoutMs: 300, bounds: { maxBytes: 2, overflow: "error" } }).then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(UnknownOutcomeError);
  });

  it("PERF-10: a secret cut by the stderr cap is redacted even when the timeout note follows it", async () => {
    // run and exec print the secret and hang; ps (used to reap the timed-out job) finds no container.
    fakeDocker(`case "$1" in run|exec) printf 'xxxxxxxxxxSUPERSECRETVALUE' >&2; sleep 5 ;; *) ;; esac`);
    const policy = { limits: { maxStderrBytes: 15 }, secrets: { allowed: ["TOKEN"], redactFromLogs: true } };
    const env = { TOKEN: "SUPERSECRETVALUE" };
    const run = await new Capsule({ adapter: docker({ checkAvailable: async () => true }), receipts: true, policy }).job.run({
      image: "img",
      command: "x",
      env,
      timeoutMs: 300
    });
    const stderr = run.result?.stderr ?? "";
    expect(stderr).not.toContain("SUPER");
    expect(stderr.startsWith("xxxxxxxxxx[REDACTED]\nCommand timed out after 300ms")).toBe(true);
    expect(JSON.stringify(run.receipt)).not.toContain("SUPER");

    const adapter = docker({
      checkAvailable: async () => true,
      runner: (args, options) =>
        args[0] === "exec" ? runDocker(args, options) : Promise.resolve({ exitCode: 0, stdout: args[0] === "create" ? "box-1\n" : "", stderr: "" })
    });
    const box = await new Capsule({ adapter, policy }).sandbox.create({});
    const error = (await box.exec({ command: "x", env, timeoutMs: 300 }).catch((caught: unknown) => caught)) as UnknownOutcomeError;
    expect(error).toBeInstanceOf(UnknownOutcomeError);
    const cause = error.cause as { cause?: { stderr?: string } } & { stderr?: string };
    const serialized = JSON.stringify({ cause, inner: (cause as { cause?: unknown }).cause });
    expect(serialized).toContain("[REDACTED]");
    expect(serialized).not.toContain("SUPER");
  });
  it("CD-BOUNDS: deadlineMs kills the local CLI and keeps the output captured so far", async () => {
    const pidFile = join(binDir, "exec.pid");
    fakeDocker(`printf 'partial'; echo $$ > "${pidFile}"; exec sleep 5`);
    const bounds = { ...defaultCaptureBounds, deadlineMs: 100 };
    const started = Date.now();
    const result = await runDocker(["exec", "c", "x"], { deadlineMs: 100, outputBounds: { stdout: bounds, stderr: bounds } });
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(result).toMatchObject({
      exitCode: 124,
      deadlineExceeded: true,
      stdout: "partial",
      stderr: "Capture deadline of 100ms expired",
      timeoutNote: "Capture deadline of 100ms expired"
    });
    expect(result.timedOut).toBeUndefined();
    expect(result.truncation?.stdout).toMatchObject({ capturedBytes: 7 });
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    await vi.waitFor(() => expect(processAlive(pid)).toBe(false), { timeout: 2_000 });
  });

  it("CD-BOUNDS: timeoutMs and deadlineMs are independent and the earlier one stops the CLI", async () => {
    fakeDocker("sleep 5");
    const byTimeout = await runDocker(["exec", "c", "x"], { timeoutMs: 100, deadlineMs: 5_000 });
    expect(byTimeout).toMatchObject({ exitCode: 124, timedOut: true, timeoutNote: "Command timed out after 100ms" });
    expect(byTimeout.deadlineExceeded).toBeUndefined();
    const byDeadline = await runDocker(["exec", "c", "x"], { timeoutMs: 5_000, deadlineMs: 100 });
    expect(byDeadline).toMatchObject({ exitCode: 124, deadlineExceeded: true, timeoutNote: "Capture deadline of 100ms expired" });
    expect(byDeadline.timedOut).toBeUndefined();
  });

  it("CD-BOUNDS: through the adapter the deadline rejects sandbox.exec as an unknown outcome with the captured output", async () => {
    fakeDocker(`case "$1" in exec) printf 'partial'; sleep 5 ;; *) ;; esac`);
    const adapter = docker({
      checkAvailable: async () => true,
      runner: (args, options) =>
        args[0] === "exec" ? runDocker(args, options) : Promise.resolve({ exitCode: 0, stdout: args[0] === "create" ? "box-1\n" : "", stderr: "" })
    });
    const store = new MemoryReceiptStore();
    const box = await new Capsule({ adapter, receipts: true, receiptStore: store }).sandbox.create({});
    const started = Date.now();
    const error = (await box.exec({ command: "x", bounds: { deadlineMs: 100, maxBytes: 4 } }).catch((caught: unknown) => caught)) as UnknownOutcomeError;
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(error).toBeInstanceOf(UnknownOutcomeError);
    expect(error.message).toContain("deadline of 100ms");
    expect(error.resource).toMatchObject({ provider: "docker", kind: "sandbox", nativeId: "box-1" });
    const details = (error.cause as { cause?: { stdout?: string; truncation?: unknown } }).cause;
    expect(details).toMatchObject({ stdout: "part", truncation: { stdout: { truncated: true, reason: "bytes", limit: 4 } } });
    expect(store.receipts.some((receipt) => receipt.type === "sandbox.exec")).toBe(false);
  });
});
