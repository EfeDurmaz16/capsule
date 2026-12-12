import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { ExecutionEnv, Result } from "@earendil-works/pi-durable/env";

interface Entry {
  readonly path: string;
  readonly sha256: string;
  readonly base64: string;
}

/** File contents only. Keep the digest in trusted storage when persisting the manifest. */
export interface WorkspaceSnapshot {
  readonly version: 1;
  readonly sha256: string;
  readonly files: readonly Entry[];
}

const maxFile = 1024 * 1024;
const maxTotal = 8 * maxFile;
const sensitiveName =
  /(?:^|[._-])(?:env|credentials?|secrets?|tokens?|passwords?|passwd|id_rsa|id_dsa|id_ecdsa|id_ed25519|private|key|pem|p12|pfx|jks|kubeconfig|netrc)(?:$|[._-])/i;
const sensitiveContent =
  /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY-----|(?:password|api[_-]?key|secret|access[_-]?token)["']?\s*[:=]|Bearer\s+\S+|(?:gh[pousr]_|github_pat_|sk-|AKIA)[\w-]{12,}|\/(?:Users|home)\/[^/\s]+\/|[a-z]:\\Users\\/i;

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Unsafe, oversized or corrupt workspace snapshot");
}

// FileError can contain an absolute host path or provider-specific diagnostics.
function value<T>(result: Result<T, unknown>): T {
  if (!result.ok) throw new Error("Workspace snapshot I/O failed");
  return result.value;
}

function checkPaths(paths: readonly string[]) {
  check(Array.isArray(paths) && paths.length > 0 && paths.length <= 128);
  const seen = new Set<string>();
  for (const path of paths) {
    check(typeof path === "string" && path.length <= 240);
    const parts = path.split("/");
    check(parts.length <= 16);
    for (const part of parts) {
      check(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part) && !sensitiveName.test(part));
    }
    const name = path.toLowerCase();
    check(!seen.has(name));
    seen.add(name);
  }
  for (const name of seen) {
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) {
      check(!seen.has(name.slice(0, i)));
    }
  }
}

function hash(data: string | Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

function digest(files: readonly Entry[]) {
  return hash(JSON.stringify([1, files.map(({ path, sha256 }) => [path, sha256])]));
}

function checkContents(bytes: Buffer, remaining: number) {
  check(bytes.length <= Math.min(maxFile, remaining));
  check(!sensitiveContent.test(bytes.toString("latin1")));
}

// Keep remote file handles bounded. Drain the entire batch before cleanup or
// rollback can run, and report failures in manifest order.
async function inBatches<T, U>(items: readonly T[], task: (item: T) => Promise<U>): Promise<U[]> {
  const width = 4;
  const results: U[] = [];
  for (let i = 0; i < items.length; i += width) {
    const batch = await Promise.allSettled(items.slice(i, i + width).map(task));
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      results.push(result.value);
    }
  }
  return results;
}

async function read(env: ExecutionEnv, path: string, budget: { remaining: number }) {
  for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
    check(value(await env.fileInfo(path.slice(0, i), ctx)).kind === "directory");
  }
  const reader = value(await env.openBinaryReader(path, { noFollow: true }, ctx));
  try {
    const { kind, size, mtimeMs } = value(await reader.info(ctx));
    // Reserve before the next await so concurrent readers cannot spend the same bytes.
    const remaining = budget.remaining;
    check(kind === "file" && Number.isSafeInteger(size) && size >= 0 && size <= Math.min(maxFile, remaining));
    budget.remaining -= size;
    const bytes = Buffer.from(value(await reader.read(0, size + 1, ctx)));
    const after = value(await reader.info(ctx));
    check(bytes.length === size && after.size === size && after.mtimeMs === mtimeMs);
    checkContents(bytes, remaining);
    return bytes;
  } finally {
    await reader.close(ctx);
  }
}

/**
 * Select only reviewed, non-secret files in a trusted, quiescent workspace.
 * Name and content checks cannot detect arbitrary secrets or concurrent writers.
 */
export async function snapshot(env: ExecutionEnv, paths: readonly string[]): Promise<WorkspaceSnapshot> {
  check(Array.isArray(paths) && paths.length <= 128);
  const selected = [...paths];
  checkPaths(selected);
  selected.sort();
  check(value(await env.fileInfo(".", ctx)).kind === "directory");
  const budget = { remaining: maxTotal };
  const files = await inBatches(selected, async (path) => {
    const bytes = await read(env, path, budget);
    return { path, sha256: hash(bytes), base64: bytes.toString("base64") };
  });
  return { version: 1, sha256: digest(files), files };
}

/** Restore into an exclusive, empty workspace. Discard this destination on any failure. */
export async function restore(env: ExecutionEnv, data: WorkspaceSnapshot): Promise<void> {
  check(data?.version === 1 && Array.isArray(data.files) && data.files.length <= 128);
  const files: Entry[] = [];
  for (const entry of data.files) {
    check(entry && typeof entry === "object");
    const { path, sha256, base64 }: Entry = entry;
    files.push({ path, sha256, base64 });
  }
  checkPaths(files.map((file) => file.path));
  let remaining = maxTotal;
  const decoded = files.map(({ path, base64, sha256 }) => {
    check(typeof base64 === "string" && base64.length <= Math.ceil(maxFile / 3) * 4);
    const bytes = Buffer.from(base64, "base64");
    checkContents(bytes, remaining);
    check(bytes.toString("base64") === base64 && hash(bytes) === sha256);
    remaining -= bytes.length;
    return { path, bytes, sha256 };
  });
  check(digest(files) === data.sha256);
  check(value(await env.fileInfo(".", ctx)).kind === "directory");
  const dir = value(await env.openDirReader(".", ctx));
  try {
    const page = value(await dir.next(1, ctx));
    if (page.entries.length || !page.done) throw new Error("Workspace restore requires an empty destination");
  } finally {
    await dir.close(ctx);
  }
  await inBatches(decoded, async ({ path }) => {
    const existing = await env.fileInfo(path, ctx);
    check(!existing.ok && existing.error.code === "not_found");
  });
  await inBatches(decoded, async ({ path, bytes }) => {
    value(await env.writeFile(path, bytes, ctx));
  });
  await inBatches(decoded, async ({ path, bytes, sha256 }) => {
    check(hash(await read(env, path, { remaining: bytes.length })) === sha256);
  });
}
