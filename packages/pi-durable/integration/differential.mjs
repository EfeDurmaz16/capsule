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
import { trace, normalize } from "./file-sequences.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm, realpath, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createBashTool, createReadTool } from "@earendil-works/pi-durable/tools";

// The local filesystem is the comparison oracle only. The remote operation always goes through Capsule.
async function pair(remote, run) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-oracle-")));
  try {
    const local = new NodeExecutionEnv({ cwd: root });
    const remoteRoot = getOrThrow(await remote.canonicalPath(".", ctx));
    const compare = async (operation, label) => {
      const expected = normalize(await operation(local), root);
      const actual = normalize(await operation(remote), remoteRoot);
      assert.deepEqual(actual, expected, label);
      return expected;
    };
    await run(compare);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Node must run on the same OS as the daemon. In particular, a rename with a
// missing source and a non-directory parent can return ENOENT on macOS and
// ENOTDIR on Linux. Compare the actual error codes without weakening parity.
export async function compareFiles(remote) {
  const source = import.meta.resolve("@earendil-works/pi-durable/env/node");
  const dir = getOrThrow(await remote.createTempDir("pi-reference-", ctx));
  for (const name of ["node.js", "index.js", "node-watch.js", "line-scan.js", "decode.js"]) {
    getOrThrow(await remote.writeFile(dir + "/" + name, await readFile(new URL(name, source)), ctx));
  }
  getOrThrow(await remote.writeFile(dir + "/file-sequences.mjs", await readFile(new URL("./file-sequences.mjs", import.meta.url)), ctx));
  getOrThrow(await remote.writeFile(dir + "/package.json", '{"type":"module"}', ctx));
  getOrThrow(
    await remote.writeFile(
      dir + "/reference.mjs",
      `
    import {NodeExecutionEnv} from "./node.js";
    import {trace} from "./file-sequences.mjs";
    import {mkdir,writeFile} from "node:fs/promises";
    await mkdir("oracle");
    const env = new NodeExecutionEnv({cwd:process.cwd()+"/oracle"});
    await writeFile("expected.json",JSON.stringify(await trace(env,{})));
  `,
      ctx
    )
  );
  const result = getOrThrow(await remote.exec(["node", "reference.mjs"], { cwd: dir, timeout: 90 }, ctx));
  assert.equal(result.exitCode, 0, "Linux NodeExecutionEnv reference failed");
  const expected = JSON.parse(getOrThrow(await remote.readTextFile(dir + "/expected.json", ctx)));
  const actual = await trace(remote, ctx);
  assert.equal(actual.length, 60 * 26); // 25 operations plus one fresh directory per seed
  assert.equal(actual.length, expected.length);
  for (const [i, entry] of actual.entries()) assert.deepEqual(entry, expected[i], entry[0]);
}

export function compareTools(remote) {
  return pair(remote, async (compare) => {
    const files = [
      ["text.txt", "one\ntwo\n\nthree"],
      ["big.txt", "line\n".repeat(3000)],
      ["long.txt", "é".repeat(40000) + "\nend"],
      ["bom.txt", "\ufeffhello"],
      ["bad.txt", Uint8Array.from([0x61, 0xe2, 0x82, 0x0a, 0x62])]
    ];
    for (const [name, data] of files) getOrThrow(await compare((env) => env.writeFile(name, data, ctx), name));
    const cases = [
      ...files.map(([path]) => ({ path })),
      { path: "text.txt", offset: 2, limit: 1 },
      { path: "missing.txt" },
      { command: "cat text.txt; exit 0" },
      { command: "echo err >&2; exit 0" },
      { command: "exit 3" },
      { command: "printf 'a\\nb'; ls" }
    ];
    for (const args of cases) {
      const tool = args.command ? createBashTool() : createReadTool();
      const expected = await compare(async (env) => {
        let output = "";
        const api = {
          env,
          output: (chunk) => {
            output += String(chunk);
          },
          retainedOutput: () => ({ text: output, truncated: false }),
          diagnostic() {},
          async details() {}
        };
        try {
          return { result: await tool.execute(args, api, ctx), output };
        } catch (error) {
          return { error: error.message, output };
        }
      }, JSON.stringify(args));
      if (args.path !== "missing.txt") assert.ok("result" in expected, JSON.stringify(args));
    }
  });
}

export function compareSpecialFiles(remote) {
  return pair(remote, async (compare) => {
    await compare(async (env) => {
      assert.equal(getOrThrow(await env.exec(["mkfifo", "fifo"], undefined, ctx)).exitCode, 0);
      getOrThrow(await env.createDir("dir", undefined, ctx));
      const read = async (method, path) => (method === "readTextLines" ? env.readTextLines(path, undefined, ctx) : env[method](path, ctx));
      const results = [];
      for (const method of ["readTextFile", "readBinaryFile", "readTextLines"]) {
        const write = env.exec("printf 'fifo text\\n' > fifo", { timeout: 10 }, ctx);
        results.push(await read(method, "fifo"), await read(method, "/dev/null"), await read(method, "dir"));
        assert.equal(getOrThrow(await write).exitCode, 0);
      }
      const opened = await env.openTextLineReader("dir", ctx);
      results.push(opened.ok);
      if (opened.ok) {
        try {
          results.push(await opened.value.readLine(ctx));
        } finally {
          await opened.value.close(ctx);
        }
      }
      return results;
    }, "special files");
  });
}

// APFS refuses the upstream fixture's byte names. Use Node inside Linux to create and enumerate them.
export async function compareNames(remote) {
  const setup = `
    import {writeFileSync, existsSync, readdirSync, opendirSync} from "node:fs";
    for (const hex of ["62","61ff","c3a9","61fe7a","7a"]) writeFileSync(Buffer.from(hex, "hex"), "x");
    const list = readdirSync(".").filter(existsSync);
    const dir = opendirSync(".");
    const stream = [];
    for (let item; (item = dir.readSync()); ) if (existsSync(item.name)) stream.push(item.name);
    dir.closeSync();
    console.log(JSON.stringify({ list, stream }));
  `;
  let output = "";
  const result = getOrThrow(
    await remote.exec(
      ["node", "--input-type=module", "-e", setup],
      {
        onOutput(text) {
          output += text;
        }
      },
      ctx
    )
  );
  assert.equal(result.exitCode, 0);
  const expected = JSON.parse(output);
  assert.deepEqual(expected.list, ["b", "z", "é"]);
  const namesOf = (entries) => entries.map(({ name }) => name);
  assert.deepEqual(namesOf(getOrThrow(await remote.listDir(".", ctx))), expected.list);
  const reader = getOrThrow(await remote.openDirReader(".", ctx));
  try {
    const first = getOrThrow(await reader.next(2, ctx));
    const second = getOrThrow(await reader.next(2, ctx));
    assert.equal(first.done, false);
    assert.equal(second.done, true);
    assert.deepEqual(namesOf(first.entries), expected.stream.slice(0, 2));
    assert.deepEqual(namesOf(second.entries), expected.stream.slice(2));
  } finally {
    await reader.close(ctx);
  }
}
