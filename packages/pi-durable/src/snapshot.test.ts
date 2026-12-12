import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, expect, test, vi } from "vitest";
import { restore, snapshot } from "./snapshot.js";

const roots: string[] = [];

async function workspace() {
  const cwd = await mkdtemp(join(tmpdir(), "pi-snapshot-"));
  roots.push(cwd);
  return new NodeExecutionEnv({ cwd });
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("moves only reviewed paths, including empty and binary files", async () => {
  const src = await workspace();
  const dst = await workspace();
  const bytes = Buffer.from([0xff, 0, 1, 2]);
  await mkdir(join(src.cwd, "out"));
  await writeFile(join(src.cwd, "out/a.bin"), bytes);
  await writeFile(join(src.cwd, "empty"), "");
  await writeFile(join(src.cwd, ".env"), "private");
  const data = await snapshot(src, ["out/a.bin", "empty"]);
  expect(data).toEqual(await snapshot(src, ["empty", "out/a.bin"]));
  expect(JSON.stringify(data)).not.toContain(src.cwd);
  await restore(dst, JSON.parse(JSON.stringify(data)));
  expect(await readFile(join(dst.cwd, "out/a.bin"))).toEqual(bytes);
  expect(await readdir(dst.cwd)).toEqual(["empty", "out"]);
  await expect(restore(dst, data)).rejects.toThrow("empty destination");
});

test("rejects unsafe lists before touching the filesystem", async () => {
  const env = await workspace();
  const info = vi.spyOn(env, "fileInfo");
  for (const paths of [
    [],
    ["/etc/passwd"],
    ["~/a"],
    ["file://a"],
    ["x/../x"],
    ["a\\b"],
    ["x//y"],
    [".git/config"],
    ["a/.env"],
    ["id_rsa"],
    ["secret.json"],
    ["abc.pem"],
    ["x", "X"],
    ["a", "a/b"],
    Array(129).fill("x")
  ])
    await expect(snapshot(env, paths)).rejects.toThrow("Unsafe");
  expect(info).not.toHaveBeenCalled();
});

test("rejects symlink components on both sides and redacts filesystem errors", async () => {
  const env = await workspace();
  const outside = await workspace();
  await writeFile(join(outside.cwd, "file"), "unchanged");
  await symlink(outside.cwd, join(env.cwd, "link"));
  await symlink(join(outside.cwd, "file"), join(env.cwd, "file"));
  for (const path of ["link/file", "file", "missing"]) {
    await expect(snapshot(env, [path])).rejects.toThrow(/^Unsafe|^Workspace snapshot I\/O failed$/);
  }
  await expect(restore(env, await snapshot(outside, ["file"]))).rejects.toThrow("empty destination");
  expect(await readFile(join(outside.cwd, "file"), "utf8")).toBe("unchanged");
});

test("rejects credential markers, host paths, and oversized files", async () => {
  const env = await workspace();
  for (const content of ["api_key=test", "-----BEGIN OPENSSH PRIVATE KEY-----", "/Users/example/file", Buffer.alloc(1024 * 1024 + 1)]) {
    await writeFile(join(env.cwd, "a"), content);
    await expect(snapshot(env, ["a"])).rejects.toThrow("Unsafe");
  }
});

test("verifies every entry and manifest before writing any files", async () => {
  const env = await workspace();
  const dst = await workspace();
  await writeFile(join(env.cwd, "a"), "a");
  await writeFile(join(env.cwd, "b"), "b");
  const data = await snapshot(env, ["a", "b"]);
  for (const change of [{ path: "../b" }, { path: "c" }, { base64: "YQ==" }, { base64: "Yg" }, { sha256: "" }]) {
    await expect(restore(dst, { ...data, files: [data.files[0], { ...data.files[1], ...change }] })).rejects.toThrow("Unsafe");
  }
  await expect(restore(dst, { ...data, files: data.files.slice(1) })).rejects.toThrow("Unsafe");
  expect(await readdir(dst.cwd)).toEqual([]);
});

test("detects silent write corruption on readback without touching the source", async () => {
  const src = await workspace();
  const dst = await workspace();
  await writeFile(join(src.cwd, "a"), "original");
  const write = dst.writeFile.bind(dst);
  vi.spyOn(dst, "writeFile").mockImplementation((path, _, ctx) => write(path, "bad", ctx));
  await expect(restore(dst, await snapshot(src, ["a"]))).rejects.toThrow("Unsafe");
  expect(await readFile(join(src.cwd, "a"), "utf8")).toBe("original");
});

test("bounds aggregate data and rejects sparse manifests before writes", async () => {
  const src = await workspace();
  const dst = await workspace();
  const paths = Array.from({ length: 9 }, (_, i) => "chunk" + i);
  for (const path of paths) await writeFile(join(src.cwd, path), Buffer.alloc(1024 * 1024));
  // Two one-byte files compete for the final byte of the aggregate budget.
  const open = src.openBinaryReader.bind(src);
  let reads = 0;
  const spy = vi.spyOn(src, "openBinaryReader").mockImplementation(async (...args) => {
    const result = await open(...args);
    if (result.ok) {
      const read = result.value.read.bind(result.value);
      vi.spyOn(result.value, "read").mockImplementation((...params) => {
        reads++;
        return read(...params);
      });
    }
    return result;
  });
  await writeFile(join(src.cwd, "chunk0"), Buffer.alloc(1024 * 1024 - 1));
  await writeFile(join(src.cwd, "chunk8"), "x");
  await writeFile(join(src.cwd, "chunk9"), "x");
  await expect(snapshot(src, [...paths, "chunk9"])).rejects.toThrow("Unsafe");
  expect(reads).toBe(9);
  spy.mockRestore();
  const data = await snapshot(src, ["chunk0"]);
  await expect(restore(dst, { ...data, files: new Array(2) })).rejects.toThrow("Unsafe");
  await expect(restore(dst, { ...data, files: paths.map((path) => ({ ...data.files[0], path })) })).rejects.toThrow("Unsafe");
  expect(await readdir(dst.cwd)).toEqual([]);
});

test("bounds parallel readers and preserves sorted entries across shared directories", async () => {
  const src = await workspace();
  const dst = await workspace();
  await mkdir(join(src.cwd, "src"));
  const paths = Array.from({ length: 9 }, (_, i) => "src/f" + i);
  await Promise.all(paths.map((path) => writeFile(join(src.cwd, path), path)));
  const open = src.openBinaryReader.bind(src);
  let active = 0;
  let peak = 0;
  vi.spyOn(src, "openBinaryReader").mockImplementation(async (...args) => {
    expect(args[1]?.noFollow).toBe(true);
    peak = Math.max(peak, ++active);
    const result = await open(...args);
    if (result.ok) {
      const close = result.value.close.bind(result.value);
      vi.spyOn(result.value, "close").mockImplementation(async (ctx) => {
        await close(ctx);
        active--;
      });
    }
    return result;
  });
  const data = await snapshot(src, [...paths].reverse());
  expect(peak).toBe(4);
  expect(active).toBe(0);
  expect(data.files.map((f) => f.path)).toEqual(paths);
  await restore(dst, data);
  expect(await snapshot(dst, paths)).toEqual(data);
});

test("drains in-flight writes on failure without scheduling another batch or readback", async () => {
  const src = await workspace();
  const dst = await workspace();
  const paths = ["a", "b", "c", "d", "e"];
  await Promise.all(paths.map((path) => writeFile(join(src.cwd, path), path)));
  const data = await snapshot(src, paths);
  const write = dst.writeFile.bind(dst);
  const readback = vi.spyOn(dst, "openBinaryReader");
  const finished: string[] = [];
  const writes = vi.spyOn(dst, "writeFile").mockImplementation(async (path, bytes, ctx) => {
    if (path === "a") throw new Error("fixture failure");
    const result = await write(path, bytes, ctx);
    finished.push(path);
    return result;
  });
  await expect(restore(dst, data)).rejects.toThrow("fixture failure");
  expect(writes).toHaveBeenCalledTimes(4);
  expect(finished.sort()).toEqual(["b", "c", "d"]);
  expect(readback).not.toHaveBeenCalled();
});
