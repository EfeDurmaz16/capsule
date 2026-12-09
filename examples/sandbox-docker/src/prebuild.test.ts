import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "@capsule-sdk/core";
import { expect, test, vi } from "vitest";
import { prebuildDockerWorker } from "./prebuild.js";

const base = "node@sha256:" + "a".repeat(64);
const digest = "sha256:" + "b".repeat(64);
const image = "capsule-local-worker@" + digest;
const bytes = Buffer.from("#!/bin/sh\nexit 0\n");
const input = { base, platform: "linux/arm64" as const, worker: bytes, workerSha256: sha256(bytes) };
const ok = { exitCode: 0, stdout: "", stderr: "" };

test("stages only verified worker bytes and resolves the immutable manifest, never the tag or config digest", async () => {
  let context = "";
  const runner = vi.fn(async (args: string[]) => {
    if (args[0] === "buildx") {
      expect(args).toEqual(expect.arrayContaining(["--load", "--network", "none", "--platform", input.platform, "SOURCE_DATE_EPOCH=0"]));
      expect(args).not.toContain("--push");
      context = args.at(-1)!;
      expect((await readdir(context)).sort()).toEqual(["Dockerfile", "worker"]);
      expect(await readFile(join(context, "worker"))).toEqual(bytes);
      expect((await stat(join(context, "worker"))).mtimeMs).toBe(0);
      expect(await readFile(join(context, "Dockerfile"), "utf8")).toContain("FROM " + base + "\nCOPY --chmod=0555 worker /usr/local/bin/capsule-worker");
      await writeFile(
        args[args.indexOf("--metadata-file") + 1]!,
        JSON.stringify({ "containerimage.digest": digest, "containerimage.config.digest": "sha256:" + "e".repeat(64) })
      );
      return ok;
    }
    expect(args.at(-1)).toBe(image);
    return { ...ok, stdout: JSON.stringify([[image], "linux", "arm64", input.workerSha256]) };
  });
  const worker = Buffer.from(bytes);
  const build = prebuildDockerWorker({ ...input, worker }, runner);
  worker.fill(0);
  await expect(build).resolves.toBe(image);
  expect(runner).toHaveBeenCalledTimes(2);
  await expect(stat(context)).rejects.toMatchObject({ code: "ENOENT" });
});

test("rejects tag-only, injected, unsupported and unverified inputs before invoking Docker", async () => {
  const runner = vi.fn();
  for (const patch of [
    { base: "node:22" },
    { base: base + "\nRUN true" },
    { workerSha256: "0".repeat(64) },
    { worker: Buffer.alloc(0), workerSha256: sha256("") }
  ]) {
    await expect(prebuildDockerWorker({ ...input, ...patch }, runner)).rejects.toThrow();
  }
  // @ts-expect-error Deliberately exercise runtime validation for JS callers.
  await expect(prebuildDockerWorker({ ...input, platform: "linux/mips" }, runner)).rejects.toThrow(/platform/);
  expect(runner).not.toHaveBeenCalled();
});

test.each([
  ["missing manifest", {}, [], /manifest digest/],
  ["digest drift", { "containerimage.digest": digest }, [["other"], "linux", "arm64", input.workerSha256], /identity mismatch/],
  ["worker drift", { "containerimage.digest": digest }, [[image], "linux", "arm64", "wrong"], /identity mismatch/],
  ["architecture drift", { "containerimage.digest": digest }, [[image], "linux", "amd64", input.workerSha256], /identity mismatch/]
] as const)("fails closed on %s and removes the build context", async (_, metadata, inspection, rejection) => {
  let context = "";
  await expect(
    prebuildDockerWorker(input, async (args) => {
      if (args[0] === "buildx") {
        context = args.at(-1)!;
        await writeFile(args[args.indexOf("--metadata-file") + 1]!, JSON.stringify(metadata));
        return ok;
      }
      return { ...ok, stdout: JSON.stringify(inspection) };
    })
  ).rejects.toThrow(rejection);
  await expect(stat(context)).rejects.toMatchObject({ code: "ENOENT" });
});

test("rejects an Engine without a local manifest mapping rather than using the saved tag", async () => {
  const runner = vi.fn(async (args: string[]) => {
    if (args[0] === "buildx") {
      await writeFile(args[args.indexOf("--metadata-file") + 1]!, JSON.stringify({ "containerimage.digest": digest }));
      return ok;
    }
    return { ...ok, exitCode: 1, stderr: "No such image" };
  });
  await expect(prebuildDockerWorker(input, runner)).rejects.toThrow(/unavailable locally/);
  expect(runner).toHaveBeenCalledTimes(2);
});
