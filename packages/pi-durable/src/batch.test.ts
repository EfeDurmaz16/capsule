import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, expect, test, vi } from "vitest";
import { restoreBatch, snapshot, type WorkspaceSnapshot } from "./snapshot.js";

const roots: string[] = [];
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

async function workspace() {
  const cwd = await mkdtemp(join(tmpdir(), "pi-batch-"));
  roots.push(cwd);
  return new NodeExecutionEnv({ cwd });
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// Signatures here are plain content digests. A valid digest must never bypass host-side checks.
function manifest(entries: [string, string | Buffer][]): WorkspaceSnapshot {
  const files = entries.map(([path, content]) => ({ path, sha256: hash(content), base64: Buffer.from(content).toString("base64") }));
  return { version: 1, files, sha256: hash(JSON.stringify([1, files.map((file) => [file.path, file.sha256])])) };
}

test("round trips nested, binary and empty files in one upload without putting contents in command arguments", async () => {
  const dst = await workspace();
  const text = "fixed-fixture-8675309; $(false)\n";
  const data = manifest([
    ["copy", text],
    ["pkg/lib/data.bin", Buffer.from([0, 0xff, 0x80, 1])],
    ["pkg/lib/empty", ""],
    ["pkg/test.txt", "nested"]
  ]);
  const write = vi.spyOn(dst, "writeFile");
  const exec = vi.spyOn(dst, "exec");
  await restoreBatch(dst, JSON.parse(JSON.stringify(data)));
  expect(write).toHaveBeenCalledTimes(1);
  expect(exec).toHaveBeenCalled();
  for (const [command, options] of exec.mock.calls) {
    const request = JSON.stringify([command, options]);
    expect(request).not.toContain("fixed-fixture-8675309");
    expect(request).not.toContain(data.files[0].base64);
    expect(request).not.toContain(dst.cwd);
  }
  expect((await readdir(dst.cwd)).sort()).toEqual(["copy", "pkg"]);
  expect(
    await snapshot(
      dst,
      data.files.map((file) => file.path)
    )
  ).toEqual(data);
  await expect(restoreBatch(dst, data)).rejects.toThrow();
  expect(write).toHaveBeenCalledTimes(1);
});

test("validates the entire batch before any destination I/O even when untrusted digests match", async () => {
  const dst = await workspace();
  const calls = [vi.spyOn(dst, "exec"), vi.spyOn(dst, "fileInfo"), vi.spyOn(dst, "openDirReader"), vi.spyOn(dst, "writeFile")];
  const data = manifest([["a", "abc"]]);
  for (const invalid of [
    { ...data, sha256: "0".repeat(64) },
    { ...data, files: [{ ...data.files[0], base64: "YWJk" }] },
    { ...data, files: [{ ...data.files[0], base64: "YWJj\n" }] },
    { ...data, files: new Array(2) },
    manifest([]),
    manifest([
      ["valid", "safe"],
      ["bad.env", "hidden"]
    ]),
    manifest([
      ["a", "safe"],
      ["b", "api_key=test"]
    ]),
    manifest([["a", "/Users/example/private"]]),
    manifest([["../escape", "outside"]]),
    manifest([
      ["a", "file"],
      ["A/x", "child"]
    ]),
    manifest([
      ["a", "first"],
      ["A", "second"]
    ]),
    manifest([["big", Buffer.alloc(1024 * 1024 + 1)]]),
    manifest(Array.from({ length: 129 }, (_, i) => ["file" + i, ""])),
    manifest(Array.from({ length: 9 }, (_, i) => ["file" + i, Buffer.alloc(1024 * 1024)]))
  ]) {
    await expect(restoreBatch(dst, invalid)).rejects.toThrow();
  }
  for (const call of calls) expect(call).not.toHaveBeenCalled();
  expect(await readdir(dst.cwd)).toEqual([]);
});

test("rejects a link at preflight or inserted between upload and extraction", async () => {
  const outside = await workspace();
  await writeFile(join(outside.cwd, "file"), "external");
  const data = manifest([["sub/file", "new"]]);
  for (const late of [false, true]) {
    const dst = await workspace();
    const link = () => symlink(outside.cwd, join(dst.cwd, "sub"));
    if (!late) await link();
    const write = dst.writeFile.bind(dst);
    const upload = vi.spyOn(dst, "writeFile").mockImplementation(async (...args) => {
      const result = await write(...args);
      if (late) await link();
      return result;
    });
    await expect(restoreBatch(dst, data)).rejects.toThrow();
    expect(upload).toHaveBeenCalledTimes(late ? 1 : 0);
    expect(await readFile(join(outside.cwd, "file"), "utf8")).toBe("external");
  }
});

test("rejects a corrupt upload and never falls back to individual files", async () => {
  const dst = await workspace();
  const write = dst.writeFile.bind(dst);
  const upload = vi.spyOn(dst, "writeFile").mockImplementation((path, _, ctx) => write(path, "corrupt", ctx));
  await expect(restoreBatch(dst, manifest([["a", "content"]]))).rejects.toThrow();
  expect(upload).toHaveBeenCalledTimes(1);
  expect(await readdir(dst.cwd)).not.toContain("a");
});

test("redacts transport diagnostics and never retries a write with an unknown outcome", async () => {
  const dst = await workspace();
  const write = dst.writeFile.bind(dst);
  const upload = vi.spyOn(dst, "writeFile").mockImplementation(async (...args) => {
    await write(...args);
    throw new Error("provider-diagnostic " + dst.cwd);
  });
  const failure = restoreBatch(dst, manifest([["a", "content"]]));
  await expect(failure).rejects.toThrow();
  await expect(failure).rejects.not.toThrow(/provider-diagnostic|pi-batch-/);
  expect(upload).toHaveBeenCalledTimes(1);
  expect(await readdir(dst.cwd)).not.toContain("a");
});

test("restores 128 files at the 8 MiB limit in one upload", async () => {
  const dst = await workspace();
  const data = manifest(Array.from({ length: 128 }, (_, i) => ["part" + i, Buffer.alloc(64 * 1024, i)]));
  const upload = vi.spyOn(dst, "writeFile");
  await restoreBatch(dst, data);
  expect(upload).toHaveBeenCalledTimes(1);
  expect(await readdir(dst.cwd)).toHaveLength(128);
  for (const file of data.files) expect(hash(await readFile(join(dst.cwd, file.path)))).toBe(file.sha256);
}, 15000);

test("never reruns extraction or rewrites files after losing the final response", async () => {
  const dst = await workspace();
  const run = dst.exec.bind(dst);
  let uploaded = false;
  const write = dst.writeFile.bind(dst);
  const upload = vi.spyOn(dst, "writeFile").mockImplementation(async (...args) => {
    const result = await write(...args);
    uploaded = true;
    return result;
  });
  let extractions = 0;
  vi.spyOn(dst, "exec").mockImplementation(async (...args) => {
    const result = await run(...args);
    if (!uploaded) return result;
    extractions++;
    throw new Error("provider-diagnostic " + dst.cwd);
  });
  await expect(restoreBatch(dst, manifest([["a", "already written"]]))).rejects.toThrow("Discard the destination");
  expect(await readFile(join(dst.cwd, "a"), "utf8")).toBe("already written");
  expect(extractions).toBe(1);
  expect(upload).toHaveBeenCalledTimes(1);
});
