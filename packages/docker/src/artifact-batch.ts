import { posix } from "node:path";
import { AdapterExecutionError } from "@capsule-sdk/core";
import type { DockerOutputBounds, runDocker } from "./docker-cli.js";

const maxFiles = 1000;
const maxBytes = 1024 * 1024;
const maxArgBytes = 64 * 1024;

// Only for trusted Linux images. Pin each component before checking its type, including the leaf.
// O_PATH avoids opening devices or blocking on FIFOs. Reopen only a verified regular file via its
// descriptor, never by traversing the original name again. No shell, globbing, tar or directory walk.
const readFiles = String.raw`
const fs = require("node:fs");
const { O_NOFOLLOW } = fs.constants;
const O_PATH = 0x200000;
const unsupported = () => process.exit(78);
if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) unsupported();
let remaining = Number(process.argv[1]);
function read(path) {
  let fd = fs.openSync("/", O_PATH);
  const parts = path.slice(1).split("/");
  for (const [i, part] of parts.entries()) {
    const next = fs.openSync("/proc/self/fd/" + fd + "/" + part, O_PATH | O_NOFOLLOW);
    fs.closeSync(fd);
    fd = next;
    const stat = fs.fstatSync(fd);
    if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) process.exit(79);
    if (i < parts.length - 1 && !stat.isDirectory()) unsupported();
    if (i === parts.length - 1 && (!stat.isFile() || stat.size > remaining)) unsupported();
  }
  const file = fs.openSync("/proc/self/fd/" + fd, "r");
  fs.closeSync(fd);
  const size = fs.fstatSync(file).size;
  if (size > remaining) unsupported();
  const data = Buffer.alloc(size + 1);
  let offset = 0;
  while (offset <= size) {
    const count = fs.readSync(file, data, offset, data.length - offset, null);
    if (!count) break;
    offset += count;
  }
  fs.closeSync(file);
  if (offset !== size) unsupported();
  remaining -= size;
  return data.toString("base64", 0, size);
}
try {
  const files = process.argv.slice(2).map((path, i) => i + ":" + read(path));
  process.stdout.write(files.join("\n") + "\n");
} catch { unsupported(); }
`;

// The wire format carries only a request index and bytes. The host owns all names and computes
// all hashes. Never include the helper output (including stderr) in logs, errors or receipts.
export async function tryArtifactBatch(
  runner: typeof runDocker,
  id: string,
  paths: string[],
  bounds: DockerOutputBounds,
  signal?: AbortSignal
): Promise<Buffer[] | undefined> {
  if (paths.length < 2 || paths.length > maxFiles || process.platform === "win32" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) return;
  let argBytes = Buffer.byteLength(readFiles) + id.length + 256;
  for (const path of paths) {
    if (!/^\/[a-zA-Z0-9_.\/-]+$/.test(path) || path !== posix.resolve("/", path) || /^\/(dev|proc|sys)(\/|$)/.test(path)) return;
    argBytes += path.length + 1;
    if (argBytes > maxArgBytes) return;
  }
  // Allow for base64 rounding per file, its index and terminator. Honor lower capture ceilings.
  const overhead = paths.length * 10;
  const budget = Math.min(maxBytes, Math.floor((bounds.stdout.maxBytes - overhead) / 4) * 3);
  if (budget <= 0) return;
  const limit = Math.ceil(budget / 3) * 4 + overhead;
  const result = await runner(["exec", "--env", "NODE_OPTIONS=", id, "/usr/local/bin/node", "-e", readFiles, "--", String(budget), ...paths], {
    timeoutMs: Math.min(5000, bounds.stdout.deadlineMs),
    signal,
    outputBounds: {
      stdout: { ...bounds.stdout, maxBytes: limit, overflow: "truncate" },
      stderr: { ...bounds.stderr, maxBytes: Math.min(4096, bounds.stderr.maxBytes), overflow: "truncate" }
    }
  });
  if (result.exitCode === 79) throw new AdapterExecutionError("Docker artifact batch refused a symbolic link or special file.");
  if ([78, 126, 127].includes(result.exitCode)) return;
  const invalid = new AdapterExecutionError("Docker artifact batch failed or returned invalid data.");
  if (result.exitCode !== 0 || result.timedOut || result.deadlineExceeded || result.truncation?.stdout.truncated || result.stdout.length > limit) throw invalid;
  let offset = 0;
  let total = 0;
  const files = paths.map((_, index) => {
    const end = result.stdout.indexOf("\n", offset);
    const prefix = index + ":";
    if (end === -1 || !result.stdout.startsWith(prefix, offset)) throw invalid;
    const encoded = result.stdout.slice(offset + prefix.length, end);
    const data = Buffer.from(encoded, "base64");
    total += data.length;
    if (total > budget || data.toString("base64") !== encoded) throw invalid;
    offset = end + 1;
    return data;
  });
  if (offset !== result.stdout.length) throw invalid;
  return files;
}
