/*
Adapted for independent filesystems from earendil-works/pi at 462b28f8,
packages/env/test/differential.test.ts. Keep generator order and seeds in sync.

MIT License

Copyright (c) 2026 Earendil Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function normalize(value, root) {
  const json = JSON.stringify(value, (key, field) => {
    if (field instanceof Uint8Array) return { bytes: Buffer.from(field).toString("hex") };
    if (key === "mtimeMs") return "mtime";
    if (field?.ok === false) return { ok: false, code: field.error.code };
    return field;
  });
  return json === undefined ? undefined : JSON.parse(json.replaceAll(JSON.stringify(root).slice(1, -1), "<root>"));
}

const names = ["a.txt", "b", "dir", "dir/c.txt", "dir/sub", "dir/sub/d.bin", "missing", "a.txt/x"];
const contents = ["", "hello\n", "\ufeffbom\r\nline", Uint8Array.from([0xe2, 0x82, 0x0a, 0xff, 0xef, 0xbb, 0xbf]), "x".repeat(70000), "é".repeat(300001)];
const methods = [
  "writeFile",
  "appendFile",
  "readTextFile",
  "readBinaryFile",
  "readTextLines",
  "fileInfo",
  "exists",
  "listDir",
  "createDir",
  "remove",
  "renameFile",
  "truncateFile",
  "flushFile",
  "flushDir",
  "canonicalPath",
  "openBinaryReader"
];

export async function trace(env, ctx) {
  const root = await env.canonicalPath(".", ctx);
  assert.ok(root.ok);
  const results = [];
  async function compare(run, label) {
    const result = await run(env);
    const data = normalize(result, root.value);
    const canonical = JSON.stringify(data, (_key, field) =>
      field && typeof field === "object" && !Array.isArray(field)
        ? Object.fromEntries(
            Object.keys(field)
              .sort()
              .map((key) => [key, field[key]])
          )
        : field
    );
    results.push([label, createHash("sha256").update(canonical).digest("hex")]);
    return result;
  }
  for (let seed = 1; seed <= 60; seed++) {
    const next = random(seed);
    const small = (max) => Math.floor(next() * max);
    const flag = () => next() < 0.5;
    const path = () => "seed-" + seed + "/" + names[small(names.length)];
    const dir = "seed-" + seed;
    assert.ok((await compare((env) => env.createDir(dir, undefined, ctx), dir)).ok);
    for (let step = 0; step < 25; step++) {
      const method = methods[small(methods.length)];
      const args = [path()];
      switch (method) {
        case "writeFile":
        case "appendFile":
          args.push(contents[small(contents.length)]);
          break;
        case "readTextLines":
          args.push({ maxLines: small(4) });
          break;
        case "createDir":
          args.push({ recursive: flag() });
          break;
        case "remove":
          args.push({ recursive: flag(), force: flag() });
          break;
        case "renameFile":
          args.push(path());
          break;
        case "truncateFile":
          args.push(small(10));
          break;
        case "openBinaryReader":
          args.push({ noFollow: flag() });
          break;
      }
      const range = method === "openBinaryReader" ? [small(8), small(8)] : undefined;
      await compare(async (env) => {
        const result = await env[method](...args, ctx);
        if (!range || !result.ok) return result;
        const reader = result.value;
        try {
          return [await reader.read(...range, ctx), await reader.scanLines({ startLine: 0 }, ctx)];
        } finally {
          await reader.close(ctx);
        }
      }, [seed, step, method, args[0]].join(" "));
    }
  }
  return results;
}
