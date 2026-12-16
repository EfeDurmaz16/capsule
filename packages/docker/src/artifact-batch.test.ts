import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, test } from "vitest";
import { Capsule, resolveExecOutputBounds } from "@capsule-sdk/core";
import { tryArtifactBatch } from "./artifact-batch.js";
import { docker, runDocker, type DockerCommandResult, type RunDockerOptions } from "./index.js";

const paths = ["/work/z/output.bin", "/work/a/output.bin"];
const ok = { exitCode: 0, stdout: "", stderr: "" };
const batch = { ...ok, stdout: "0:AP8K\n1:\n" };

async function sandbox(reply: DockerCommandResult) {
  const calls: string[][] = [];
  let capture: RunDockerOptions | undefined;
  const adapter = docker({
    artifactBatch: "trusted-node",
    checkAvailable: async () => true,
    runner: async (args, options) => {
      calls.push(args);
      if (args[0] === "create") return { ...ok, stdout: "test-box" };
      if (args.includes("/usr/local/bin/node")) {
        capture = options;
        return reply;
      }
      if (args[0] === "cp") writeFileSync(join(args[2]!, basename(args[1]!)), "fallback");
      return ok;
    }
  });
  const box = await new Capsule({ adapter, receipts: true }).sandbox.create({});
  return { box, calls, capture: () => capture };
}

test.skipIf(process.platform === "win32")("one bounded batch preserves binary bytes, empty files, sorted layout and receipt order", async () => {
  const { box, calls, capture } = await sandbox(batch);
  const result = await box.exec({ command: ["true"], artifactPaths: paths, bounds: { maxBytes: 128 } });
  expect(calls.map(([op]) => op)).toEqual(["create", "start", "exec", "exec"]);
  expect(calls.at(-1)?.slice(-2)).toEqual(paths);
  expect(capture()?.outputBounds?.stdout.maxBytes).toBeLessThanOrEqual(128);
  const sha = (data: number[]) => createHash("sha256").update(Buffer.from(data)).digest("hex");
  expect(result.artifacts).toEqual([
    { name: "a/output.bin", path: "a/output.bin", sizeBytes: 0, sha256: sha([]) },
    { name: "z/output.bin", path: "z/output.bin", sizeBytes: 3, sha256: sha([0, 255, 10]) }
  ]);
  expect(result.receipt?.artifactHashes).toEqual([sha([]), sha([0, 255, 10])]);
  expect(JSON.stringify(result)).not.toContain("AP8K");
});

test.skipIf(process.platform === "win32").each([
  { ...batch, stdout: "1:AP8K\n0:\n" },
  { ...batch, stdout: "0:AP8K\n1:\n2:\n" },
  { ...batch, stdout: "0:AP8K\n1:" },
  { ...batch, stdout: "0:AP8K!!!\n1:\n" },
  { ...batch, stdout: "0:AP8K\n0:\n" },
  { ...batch, stdout: "0:../../host\n1:\n" },
  { ...batch, exitCode: 79 },
  { ...batch, exitCode: 124, timedOut: true },
  { ...batch, truncation: { stdout: { truncated: true, capturedBytes: 10 }, stderr: { truncated: false, capturedBytes: 0 } } }
])("rejects unsafe or malformed batch %# without copying or disclosing data", async (reply) => {
  const { box, calls } = await sandbox({ ...reply, stderr: "private input" });
  await expect(box.exec({ command: ["true"], artifactPaths: paths })).rejects.toThrow(
    /^Docker artifact batch (failed or returned invalid data|refused a symbolic link or special file)\.$/
  );
  expect(calls.some(([op]) => op === "cp")).toBe(false);
});

test.each([78, 126, 127])("unsupported helper or ineligible files (%i) fall back to the original copies", async (exitCode) => {
  const { box, calls } = await sandbox({ ...batch, exitCode });
  const result = await box.exec({ command: ["true"], artifactPaths: paths });
  expect(calls.filter(([op]) => op === "cp").map((args) => args[1])).toEqual(paths.map((path) => "test-box:" + path));
  expect(result.artifacts.map((artifact) => artifact.sizeBytes)).toEqual([8, 8]);
});

test("skips the helper before spawning on path, argument and count limits", async () => {
  for (const inputs of [
    ["/one"],
    ["/one", "relative"],
    ["/one", "/a/../two"],
    ["/one", "/two/"],
    ["/one", "/a;echo bad"],
    ["/one", "/proc/self/environ"],
    ["/one", "/" + "a".repeat(65536)],
    Array.from({ length: 1001 }, (_, index) => "/file" + index)
  ]) {
    expect(
      await tryArtifactBatch(
        async () => {
          throw Error("unexpected helper");
        },
        "box",
        inputs,
        resolveExecOutputBounds(undefined)
      )
    ).toBeUndefined();
  }
});

test.skipIf(process.platform === "win32")("valid base64 exceeding the decoded byte budget is rejected independently of the capture cap", async () => {
  const { box, calls } = await sandbox({ ...ok, stdout: "0:AAAAAA==\n1:\n" });
  await expect(box.exec({ command: ["true"], artifactPaths: paths, bounds: { maxBytes: 24 } })).rejects.toThrow(/invalid data/);
  expect(calls.some(([op]) => op === "cp")).toBe(false);
});

test.runIf(process.env.CAPSULE_ARTIFACT_BATCH_SMOKE === "1")(
  "trusted Node batching matches real Docker copies on the same isolated local sandbox",
  async () => {
    const calls: string[] = [];
    const client = (enable: boolean) =>
      new Capsule({
        policy: { network: { mode: "none" } },
        adapter: docker({
          pull: "never",
          artifactBatch: enable ? "trusted-node" : undefined,
          runner: (args, options) => {
            calls.push(args[0]!);
            return runDocker(args, options);
          }
        })
      });
    const plain = await client(false).sandbox.create({ image: "node:22-alpine" });
    try {
      const fast = await client(true).sandbox.attach({ id: plain.handle.id });
      const setup = await plain.exec({
        command: [
          "node",
          "-e",
          [
            "const fs = require('node:fs');",
            "for (let i=0;i<100;i++) {",
            "const dir='/work/d'+i; fs.mkdirSync(dir, { recursive: true });",
            "fs.writeFileSync(dir+'/out.bin', Buffer.alloc(4096,i)); }",
            "fs.writeFileSync('/work/unrequested', 'private');",
            "fs.writeFileSync('/work/large', Buffer.alloc(1048576));",
            "fs.symlinkSync('/work/unrequested', '/work/link');",
            "fs.symlinkSync('/work/d0', '/work/parent');"
          ].join("\n")
        ]
      });
      expect(setup.exitCode).toBe(0);
      for (const count of [10, 100]) {
        const artifactPaths = Array.from({ length: count }, (_, i) => "/work/d" + i + "/out.bin");
        const timings = { plain: [] as number[], batch: [] as number[] };
        for (let i = 0; i < 5; i++) {
          const measure = async (mode: keyof typeof timings) => {
            calls.length = 0;
            const start = performance.now();
            const result = await (mode === "plain" ? plain : fast).exec({ command: ["true"], artifactPaths });
            timings[mode].push(Math.round(performance.now() - start));
            expect(calls).toEqual(mode === "plain" ? ["exec", ...artifactPaths.map(() => "cp")] : ["exec", "exec"]);
            expect(result.artifacts).toHaveLength(count);
            return result.artifacts;
          };
          expect(await measure(i % 2 ? "batch" : "plain")).toEqual(await measure(i % 2 ? "plain" : "batch"));
        }
        console.log("Docker artifact collection ms", count, JSON.stringify(timings));
      }
      for (const path of ["/work/link", "/work/parent/out.bin"]) {
        await expect(fast.exec({ command: ["true"], artifactPaths: [path, "/work/d1/out.bin"] })).rejects.toThrow(/symbolic link/);
      }
      for (const path of ["/work/d0", "/work/large"]) {
        calls.length = 0;
        const result = await fast.exec({ command: ["true"], artifactPaths: [path, "/work/d1/out.bin"] });
        expect(calls).toEqual(["exec", "exec", "cp", "cp"]);
        expect(result.artifacts).toHaveLength(2);
      }
    } finally {
      await plain.destroy();
    }
  },
  120000
);
