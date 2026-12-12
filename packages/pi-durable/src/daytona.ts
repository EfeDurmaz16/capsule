import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { Daytona, DaytonaNotFoundError, Image, type Sandbox } from "@daytona/sdk";
import { Connection, packagedDaemon, RemoteExecutionEnv, type TransportEvents } from "@earendil-works/pi-env";
import { ProvisioningRolledBack } from "./state.js";

interface DaytonaOptions {
  apiKey: string;
  image: string;
  key: string;
  sandboxStatePath: string;
  existingId?: string;
}

const cwd = "/workspace";
const hex = /^[0-9a-f]{64}$/;
const idPattern = /^[a-z0-9-]{1,128}$/;
const unknown = "Daytona workspace unavailable or ownership mismatch. Outcome unknown. Do not replay.";
const unconfirmed = "Daytona cleanup unconfirmed. Check sandbox expiry.";

export function preflightDaytona(image: string) {
  if (typeof image !== "string" || !/^(?:docker\.io\/library\/)?node(?::22-bookworm)?@sha256:[0-9a-f]{64}$/.test(image)) {
    throw new Error("Expected digest-pinned node:22-bookworm image");
  }
  // SDK 0.214 also reads both dotenv files and ORs their telemetry
  // settings with otelEnabled, even with explicit endpoint and auth.
  if (
    existsSync(".env") ||
    existsSync(".env.local") ||
    process.env.NODE_DEBUG ||
    process.env.DAYTONA_OTEL_ENABLED === "true" ||
    process.env.DAYTONA_EXPERIMENTAL_OTEL_ENABLED === "true"
  )
    throw new Error("Run Daytona from a clean directory without dotenv files, debug logging or tracing");
}

function client(options: DaytonaOptions) {
  preflightDaytona(options.image);
  if (!hex.test(options.key) || !options.apiKey?.trim()) throw new Error(unknown);
  try {
    return new Daytona({
      apiKey: options.apiKey,
      apiUrl: "https://app.daytona.io/api",
      target: "eu",
      requestTimeoutMs: 15000,
      useDeprecatedPolling: true,
      otelEnabled: false
    });
  } catch {
    throw new Error(unknown);
  }
}

function build(image: string) {
  return Image.base(image).runCommands("install -d -m 0700 -o node -g node /workspace").dockerfileCommands(["USER node", "WORKDIR /workspace"]);
}

function identity(owner: string, options: DaytonaOptions) {
  if (!hex.test(owner)) throw new Error(unknown);
  return {
    name: "pi-" + owner.slice(0, 40),
    labels: {
      capsuleOwner: owner,
      capsuleKey: options.key,
      capsuleImage: createHash("sha256").update(options.image).digest("hex")
    }
  };
}

// Resolve an interrupted create by its provider-unique name. Never issue a
// second create, even if the original request timed out before returning an ID.
async function owned(api: Daytona, options: DaytonaOptions, owner: string) {
  const { name, labels } = identity(owner, options);
  const ref = options.existingId ?? name;
  if (!idPattern.test(ref)) throw new Error(unknown);
  const box = await api.get(ref);
  if (
    !idPattern.test(box.id) ||
    (options.existingId !== undefined && box.id !== options.existingId) ||
    box.name !== name ||
    Object.entries(labels).some(([k, v]) => box.labels[k] !== v)
  )
    throw new Error(unknown);
  return box;
}

function verify(box: Sandbox, image: string) {
  const expires = Date.parse(box.autoDestroyAt ?? "");
  const lifetime = expires - Date.parse(box.createdAt ?? "");
  if (
    box.state !== "started" ||
    box.user !== "node" ||
    box.public !== false ||
    !box.env ||
    Object.keys(box.env).length !== 0 ||
    box.networkBlockAll !== true ||
    box.networkAllowList ||
    box.domainAllowList ||
    box.outboundProxyUrl ||
    box.otelEndpointOverride ||
    box.linkedSandboxId ||
    box.volumes?.length ||
    box.cpu !== 1 ||
    box.memory !== 1 ||
    box.disk !== 3 ||
    box.gpu !== 0 ||
    box.autoStopInterval !== 3 ||
    box.autoDeleteInterval !== 0 ||
    !(expires > Date.now() && lifetime > 0 && lifetime <= 301000) ||
    box.buildInfo?.dockerfileContent?.trim() !== build(image).dockerfile.trim() ||
    box.buildInfo.contextHashes?.length
  )
    throw new Error(unknown);
}

async function remove(api: Daytona, options: DaytonaOptions, owner: string) {
  try {
    if ((await readFile(options.sandboxStatePath, "utf8")) !== owner) throw new Error(unconfirmed);
    const box = await owned(api, options, owner);
    const id = box.id;
    await box.delete(30, true);
    if (box.id !== id) throw new Error(unconfirmed);
    try {
      // refreshData only queries the sandbox. Daytona.get can also return a
      // 404 from a second, unrelated toolbox proxy lookup.
      await box.refreshData();
      throw new Error(unconfirmed);
    } catch (error) {
      if (!(error instanceof DaytonaNotFoundError) || error.statusCode !== 404) throw error;
    }
    await unlink(options.sandboxStatePath);
  } catch {
    throw new Error(unconfirmed);
  }
}

export async function destroyDaytona(options: DaytonaOptions) {
  const api = client(options);
  try {
    await remove(api, options, await readFile(options.sandboxStatePath, "utf8"));
  } catch {
    throw new Error(unconfirmed);
  } finally {
    await api[Symbol.asyncDispose]().catch(() => {});
  }
}

// Keep the PTY in raw mode for binary frames. An exclusive directory lock
// survives relay exit until the daemon also exits. EOF or missed pings close
// the pipe even when the caller disappears without disconnecting.
const relay = String.raw`
import fcntl, hashlib, os, select, subprocess, sys, time, tty
path, digest, token = sys.argv[1:]
os.chdir("/workspace")
if os.getuid() != 1000 or os.getgid() != 1000 or os.getcwd() != "/workspace":
    sys.exit(1)
lock = os.open(".", os.O_DIRECTORY)
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
data = open(path, "rb").read(32 * 1024 * 1024)
os.unlink(path)
if hashlib.sha256(data).hexdigest() != digest:
    sys.exit(2)
fd = os.memfd_create("pi-env")
with os.fdopen(os.dup(fd), "wb") as out:
    out.write(data)
tty.setraw(0)
daemon = subprocess.Popen(["/proc/self/fd/%d" % fd, "serve", "--token", token],
    pass_fds=(fd, lock), stdin=subprocess.PIPE, stdout=sys.stdout, stderr=subprocess.DEVNULL,
    env={"HOME":"/home/node","PATH":"/usr/local/bin:/usr/bin:/bin","USER":"node","LANG":"C.UTF-8"})
try:
    deadline = time.monotonic() + 15
    while daemon.poll() is None and time.monotonic() < deadline:
        if select.select([0], [], [], 1)[0]:
            chunk = os.read(0, 65536)
            if not chunk:
                break
            deadline = time.monotonic() + 15
            daemon.stdin.write(chunk)
            daemon.stdin.flush()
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

async function transport(box: Sandbox, token: string, events: TransportEvents, signal: AbortSignal) {
  const bytes = await readFile(packagedDaemon({ platform: "linux", arch: "x64" }));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const path = "/tmp/pi-" + randomBytes(20).toString("hex");
  signal.throwIfAborted();
  await box.fs.uploadFile(bytes, path, 30);
  signal.throwIfAborted();
  const marker = Buffer.from("PI-ENV " + token + "\n");
  let pending = Buffer.alloc(0);
  let synced = false;
  let closed = false;
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const handle = await box.process.createPty({
    id: "pi-" + randomBytes(16).toString("hex"),
    cwd,
    onData(chunk) {
      if (closed) return;
      if (!synced) {
        pending = Buffer.concat([pending, chunk]);
        const start = pending.indexOf(marker);
        if (start === -1) {
          pending = pending.subarray(-marker.length);
          return;
        }
        chunk = pending.subarray(start);
        synced = true;
        markReady();
      }
      events.data(chunk);
    }
  });
  function fail() {
    if (closed) return;
    closed = true;
    if (synced) events.end(unknown);
    else markReady();
  }
  async function close() {
    closed = true;
    await handle.kill().catch(() => {});
    await handle.disconnect().catch(() => {});
  }
  // No binary input until the daemon proves raw mode is active. Shell echo
  // cannot contain the full sync marker, even across WebSocket boundaries.
  const timer = setTimeout(fail, 15000);
  try {
    signal.throwIfAborted();
    const script = Buffer.from(relay).toString("base64");
    await handle.sendInput(`exec python3 -I -c 'import base64;exec(base64.b64decode("${script}"))' ${path} ${digest} ${token}\n`);
    void handle.wait().then(fail, fail);
    await ready;
    if (closed) throw new Error(unknown);
  } catch {
    await close();
    throw new Error(unknown);
  } finally {
    clearTimeout(timer);
  }
  let queue = Promise.resolve();
  return {
    write(data: Uint8Array) {
      queue = queue
        .then(async () => {
          for (let i = 0; !closed && i < data.length; i += 32768) await handle.sendInput(data.subarray(i, i + 32768));
        })
        .catch(fail);
    },
    close
  };
}

export async function daytonaBackend(options: DaytonaOptions) {
  const api = client(options);
  let owner = randomBytes(32).toString("hex");
  let fresh = false;
  let id = options.existingId;
  let started = false;
  let box: Sandbox;
  const connection = new Connection({
    async transport(token, events, signal) {
      if (started) throw new Error(unknown);
      started = true;
      try {
        return await transport(box, token, events, signal);
      } catch {
        throw new Error(unknown);
      }
    }
  });
  async function close() {
    await connection.close();
    await api[Symbol.asyncDispose]().catch(() => {});
  }
  async function destroy() {
    await connection.close();
    try {
      await remove(api, { ...options, existingId: id }, owner);
    } finally {
      await api[Symbol.asyncDispose]().catch(() => {});
    }
  }
  try {
    if (id === undefined) {
      try {
        await writeFile(options.sandboxStatePath, owner, { flag: "wx", mode: 0o600, flush: true });
        fresh = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    if (fresh) {
      const created = await api.create(
        {
          ...identity(owner, options),
          image: build(options.image),
          user: "node",
          resources: { cpu: 1, memory: 1, disk: 3 },
          networkBlockAll: true,
          public: false,
          autoStopInterval: 3,
          ttlMinutes: 5,
          ephemeral: true
        },
        { timeout: 90 }
      );
      id = created.id;
    } else {
      owner = await readFile(options.sandboxStatePath, "utf8");
    }
    box = await owned(api, { ...options, existingId: id }, owner);
    id = box.id;
    verify(box, options.image);
    await connection.info();
    return {
      env: new RemoteExecutionEnv({ connection, id: "daytona:" + id, cwd }),
      sandboxId: id,
      close,
      destroy
    };
  } catch {
    if (fresh && id) {
      await destroy();
      throw new ProvisioningRolledBack(unknown);
    }
    await close();
    throw new Error(unknown);
  }
}
