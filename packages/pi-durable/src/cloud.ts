import { ProvisioningRolledBack } from "./state.js";
import { createHash, randomBytes } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { Connection, packagedDaemon, RemoteExecutionEnv, type TransportEvents } from "@earendil-works/pi-env";
import { ApiClient, ConnectionConfig, Sandbox, type SandboxInfo } from "e2b";

interface CloudOptions {
  image: string;
  key: string;
  sandboxStatePath: string;
  existingId?: string;
  apiKey?: string;
}

const timeoutMs = 300_000;
const cwd = "/workspace";
const hex = /^[0-9a-f]{64}$/;
const unknown = "E2B workspace unavailable or ownership mismatch. Outcome unknown. Do not replay.";

// SDK 2.20 decodes stdout as UTF-8. Only stdout needs a binary-safe envelope.
// Hold one advisory lock until daemon shutdown. If a runner dies, stop passing
// input after three missing Pi pings and deliver EOF to the daemon.
const relay = String.raw`
import base64, fcntl, hashlib, os, select, subprocess, sys, time
path, digest, token = sys.argv[1:]
lock = open("/tmp/capsule-pi.lock", "a")
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
data = open(path, "rb").read(32 * 1024 * 1024)
os.unlink(path)
if hashlib.sha256(data).hexdigest() != digest:
    sys.exit(2)
fd = os.memfd_create("pi-env")
with os.fdopen(os.dup(fd), "wb") as out:
    out.write(data)
daemon = subprocess.Popen(["/proc/self/fd/%d" % fd, "serve", "--token", token],
                          pass_fds=(fd, lock.fileno()), stdin=subprocess.PIPE, stdout=subprocess.PIPE)
try:
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        ready, _, _ = select.select([0, daemon.stdout], [], [], 1)
        if 0 in ready:
            chunk = os.read(0, 65536)
            if not chunk:
                break
            deadline = time.monotonic() + 15
            daemon.stdin.write(chunk)
            daemon.stdin.flush()
        if daemon.stdout in ready:
            chunk = os.read(daemon.stdout.fileno(), 65536)
            if not chunk:
                break
            print(base64.b64encode(chunk).decode("ascii"), flush=True)
finally:
    try:
        daemon.stdin.close()
    finally:
        try:
            daemon.wait(timeout=5)
        except subprocess.TimeoutExpired:
            daemon.kill()
            daemon.wait()
`;

export async function createE2BTransport(box: Sandbox, token: string, events: TransportEvents, signal: AbortSignal) {
  const bytes = await readFile(packagedDaemon({ platform: "linux", arch: "x64" }));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const path = "/tmp/pi-" + randomBytes(20).toString("hex");
  signal.throwIfAborted();
  await box.files.write(path, new Blob([bytes]), { user: "user" });
  signal.throwIfAborted();
  let pending = "";
  let total = 0;
  let closed = false;
  function fail() {
    if (!closed) events.end(unknown);
    closed = true;
  }
  const handle = await box.commands.run(`exec python3 -I -c '${relay}' ${path} ${digest} ${token}`, {
    background: true,
    stdin: true,
    timeoutMs,
    cwd,
    user: "user",
    onStdout(chunk) {
      if (closed) return;
      // SDK 2.20 retains streamed stdout until the handle is released.
      total += chunk.length;
      if (total > 64 * 1024 * 1024) return fail();
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      if (pending.length > 90000) return fail();
      for (const line of lines) {
        const data = Buffer.from(line, "base64");
        if (!data.length || data.toString("base64") !== line) return fail();
        events.data(data);
      }
    }
  });
  const done = handle.wait().then(fail, fail);
  // Pi frames share one byte stream. Batch already queued bytes without
  // delaying the first send or allowing two stdin requests to race.
  const writes: Uint8Array[] = [];
  let draining: Promise<void> | undefined;
  async function drain() {
    try {
      while (!closed && writes.length) {
        const parts: Uint8Array[] = [];
        let size = 0;
        while (writes.length && size < 65536) {
          const head = writes[0];
          const part = head.subarray(0, 65536 - size);
          parts.push(part);
          size += part.length;
          if (part.length === head.length) writes.shift();
          else writes[0] = head.subarray(part.length);
        }
        const chunk = parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
        await box.commands.sendStdin(handle.pid, chunk, { requestTimeoutMs: 5000 });
      }
    } catch {
      fail();
    } finally {
      writes.length = 0;
      draining = undefined;
    }
  }
  return {
    write(data: Uint8Array) {
      if (closed || !data.length) return;
      writes.push(data);
      draining ??= Promise.resolve().then(drain);
    },
    async close() {
      closed = true;
      await draining;
      await box.commands.closeStdin(handle.pid, { requestTimeoutMs: 5000 }).catch(() => {});
      const timer = setTimeout(() => void handle.disconnect().catch(() => {}), 6000);
      try {
        await done;
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

function verify(info: SandboxInfo, id: string, owner: string, options: CloudOptions) {
  if (
    info.sandboxId !== id ||
    info.metadata.capsuleOwner !== owner ||
    info.metadata.capsuleKey !== options.key ||
    info.templateId !== options.image ||
    info.state !== "running" ||
    info.allowInternetAccess !== false ||
    info.network?.allowPublicTraffic !== false ||
    info.volumeMounts?.length ||
    !(info.cpuCount > 0 && info.cpuCount <= 2 && info.memoryMB > 0 && info.memoryMB <= 2048)
  )
    throw new Error(unknown);
}

async function ownedId(options: CloudOptions, owner: string) {
  if (!hex.test(owner)) throw new Error(unknown);
  const { existingId } = options;
  const metadata = { capsuleOwner: owner, capsuleKey: options.key };
  let id = existingId;
  if (!id) {
    const page = Sandbox.list({ apiKey: options.apiKey, query: { metadata }, limit: 2 });
    const matches = await page.nextItems();
    if (matches.length !== 1 || page.hasNext) throw new Error(unknown);
    id = matches[0].sandboxId;
  }
  if (!/^[a-z0-9-]{1,128}$/.test(id)) throw new Error(unknown);
  verify(await Sandbox.getInfo(id, { apiKey: options.apiKey }), id, owner, options);
  return id;
}

// Sandbox.getInfo maps an error body code alone to SandboxNotFoundError.
// Require both HTTP 404 and the provider's matching error before dropping intent.
async function confirmRemoval(id: string, options: CloudOptions) {
  const client = new ApiClient(new ConnectionConfig({ apiKey: options.apiKey }), { requireApiKey: true });
  for (const delay of [0, 250, 750, 1500]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const { response, error } = await client.api.GET("/sandboxes/{sandboxID}", {
      params: { path: { sandboxID: id } },
      signal: AbortSignal.timeout(5000),
      redirect: "error",
      cache: "no-store"
    });
    if (response.status === 404 && error?.code === 404) return unlink(options.sandboxStatePath);
    if (!response.ok) break;
  }
  throw new Error(unknown);
}

export async function destroyCloud(options: CloudOptions) {
  options = authorized(options);
  try {
    const owner = await readFile(options.sandboxStatePath, "utf8");
    const id = await ownedId(options, owner);
    if (!(await Sandbox.kill(id, { apiKey: options.apiKey }))) throw new Error(unknown);
    await confirmRemoval(id, options);
  } catch {
    throw new Error("E2B cleanup unconfirmed. Check sandbox expiry.");
  }
}

// Caller holds the exclusive workspace lease. Write intent BEFORE create:
// an interrupted or ambiguous create can only be reconciled, never repeated.
async function acquire(options: CloudOptions) {
  const { sandboxStatePath, existingId, image, key } = options;
  let owner = randomBytes(32).toString("hex");
  let fresh = false;
  if (existingId === undefined) {
    try {
      await writeFile(sandboxStatePath, owner, { flag: "wx", mode: 0o600, flush: true });
      fresh = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  if (!fresh) owner = await readFile(sandboxStatePath, "utf8");
  if (!hex.test(owner)) throw new Error(unknown);
  const metadata = { capsuleOwner: owner, capsuleKey: key };
  if (!fresh) {
    const id = await ownedId(options, owner);
    const box = await Sandbox.connect(id, { apiKey: options.apiKey, timeoutMs });
    if (box.sandboxId !== id) throw new Error(unknown);
    return { box, fresh, owner };
  }
  const box = await Sandbox.create(image, {
    apiKey: options.apiKey,
    metadata,
    timeoutMs,
    secure: true,
    allowInternetAccess: false,
    network: { allowPublicTraffic: false },
    lifecycle: { onTimeout: "kill" }
  });
  return { box, fresh, owner };
}

export function preflightCloud(image: string, apiKey = process.env.E2B_API_KEY) {
  if (typeof apiKey !== "string" || !apiKey.trim()) throw new Error("E2B_API_KEY required");
  if (["E2B_ACCESS_TOKEN", "E2B_DEBUG", "E2B_DOMAIN", "E2B_API_URL", "E2B_SANDBOX_URL"].some((name) => process.env[name]))
    throw new Error("E2B access token and endpoint overrides disabled");
  if (typeof image !== "string" || !/^[a-z0-9]{12,64}$/.test(image)) throw new Error("Expected E2B template ID");
}

function authorized(options: CloudOptions) {
  const apiKey = options.apiKey === undefined ? process.env.E2B_API_KEY : options.apiKey;
  preflightCloud(options.image, apiKey);
  return { ...options, apiKey };
}

export async function cloudBackend(options: CloudOptions) {
  options = authorized(options);
  if (!hex.test(options.key)) throw new Error("Expected workspace key");
  const { box, fresh, owner } = await acquire(options).catch(() => {
    throw new Error(unknown);
  });
  const sandboxId = box.sandboxId;
  let started = false;
  const connection = new Connection({
    async transport(token, events, signal) {
      if (started) throw new Error(unknown);
      started = true;
      try {
        return await createE2BTransport(box, token, events, signal);
      } catch {
        throw new Error(unknown);
      }
    }
  });
  let closed = false;
  async function destroy() {
    closed = true;
    await connection.close();
    try {
      if ((await readFile(options.sandboxStatePath, "utf8")) !== owner) throw new Error(unknown);
      await box.kill();
      await confirmRemoval(sandboxId, options);
    } catch {
      throw new Error("E2B cleanup unconfirmed. Check sandbox expiry.");
    }
  }
  try {
    verify(await box.getInfo(), sandboxId, owner, options);
    await connection.info();
    return {
      env: new RemoteExecutionEnv({ connection, id: "e2b:" + sandboxId, cwd }),
      sandboxId,
      async close() {
        if (closed) return;
        closed = true;
        await connection.close();
        // The provider hard TTL still applies if shortening fails.
        await box.setTimeout(120_000).catch(() => {});
      },
      destroy
    };
  } catch {
    await connection.close();
    if (fresh) {
      await destroy();
      throw new ProvisioningRolledBack(unknown);
    }
    throw new Error(unknown);
  }
}
