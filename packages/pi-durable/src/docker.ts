import { engineIdentity } from "./engine.js";
import { ProvisioningRolledBack } from "./state.js";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Capsule, sandboxIntentOwner, UnknownOutcomeError } from "@capsule-sdk/core";
import { docker, parseDockerSandboxConfig, runDocker } from "@capsule-sdk/docker";
import { Connection, RemoteExecutionEnv, packagedDaemon } from "@earendil-works/pi-env";

interface DockerOptions {
  image: string;
  key: string;
  sandboxStatePath: string;
  existingId?: string;
}

const cwd = "/workspace";
const digest = /^[0-9a-f]{64}$/;
const limits = { cpu: 1, memoryMb: 512, pids: 128 };

function unknown(): never {
  throw new UnknownOutcomeError("Docker workspace unavailable or changed. Command outcome unknown. Reconcile before retrying.", {
    operation: "sandbox.recover"
  });
}

async function checked(args: string[]) {
  const result = await runDocker(args, { timeoutMs: 20_000 });
  if (result.exitCode !== 0 || result.timedOut) throw new Error("Docker sandbox image or daemon setup failed.");
  return result.stdout.trim();
}

// With --init the only idle tasks are docker-init, Capsule's sh loop and its
// sleep. The fourth task is this probe. Check root ownership too, so a
// sleep rollover cannot hide a detached task. Allow a dying stream to drain.
async function assertIdle(id: string, file?: string) {
  const probe = `set -eu
read -r n </sys/fs/cgroup/pids.current
[ "$n" -le 4 ] || exit 75
for status in /proc/[0-9]*/status; do
  uid=unknown
  while read -r field value rest; do
    if [ "$field" = Uid: ]; then uid=$value; break; fi
  done <"$status" || exit 75
  [ "$uid" = 0 ] || exit 75
done
if [ "$#" = 1 ]; then
  chown 1000:1000 /workspace || exit 1
  test -f "$1" || echo install
fi`;
  for (let attempt = 0; attempt < 10; attempt++) {
    const result = await runDocker(["exec", id, "/bin/sh", "-c", probe, "probe", ...(file ? [file] : [])], { timeoutMs: 5000 });
    if (result.timedOut || (result.exitCode !== 0 && result.exitCode !== 75)) throw new Error("Docker idle or daemon setup check failed.");
    if (result.exitCode === 0) return result.stdout.trim();
    // Only a busy probe may retry. No mutation has run on this path.
    await delay(100);
  }
  throw new Error("Docker workspace is not idle. Reconcile surviving processes before recovery or migration.");
}

// Connection appends serve --token itself.
// Verify on every launch, as the same unprivileged user running the daemon.
const launch = `set -eu
file=$1
hash=$2
shift 2
printf '%s  %s\\n' "$hash" "$file" | /usr/bin/sha256sum --check --status -
exec "$file" "$@"`;

export async function preflightDocker(image: string) {
  parseDockerSandboxConfig({ image, command: ["/bin/sh"] });
  if (!/@sha256:[0-9a-f]{64}$/.test(image)) throw new Error("Docker requires a digest-pinned image.");
  const platform = await checked(["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", image]);
  if (platform !== "linux/amd64" && platform !== "linux/arm64") throw new Error("Expected a local Linux amd64 or arm64 image.");
  const binary = packagedDaemon({ platform: "linux", arch: platform === "linux/arm64" ? "arm64" : "x64" });
  const bytes = await readFile(binary).catch(() => {
    throw new Error("Pi Env does not include a readable daemon for this image.");
  });
  const hash = createHash("sha256").update(bytes).digest("hex");
  const file = "/usr/local/bin/capsule-pi-env-" + hash;

  return { binary, hash, file };
}

function validate({ key, sandboxStatePath, existingId }: DockerOptions) {
  if (!digest.test(key) || !isAbsolute(sandboxStatePath)) throw new Error("Expected a SHA-256 workspace key and absolute state path.");
  if (existingId !== undefined && !digest.test(existingId)) unknown();
}

async function owned({ image, key, sandboxStatePath, existingId }: DockerOptions, mode: "open" | "cleanup") {
  let created = false;
  let daemon: Awaited<ReturnType<typeof preflightDocker>> | undefined;
  if (mode === "open" && existingId === undefined) daemon = await preflightDocker(image);
  const adapter = docker({
    pull: "never",
    sandboxLimits: limits,
    runner: async (args, options) => {
      if (args.join(" ") === "info --format {{.ID}}") {
        const identity = engineIdentity(options?.timeoutMs);
        if (mode === "cleanup" || daemon) return identity;
        // On reattach, overlap two read-only probes. Finish both before
        // Capsule can claim an intent, even when either one fails.
        const [scope, check] = await Promise.allSettled([identity, preflightDocker(image)]);
        if (scope.status === "rejected") throw scope.reason;
        if (check.status === "rejected") throw check.reason;
        daemon = check.value;
        return scope.value;
      }
      if (args[0] !== "create") return runDocker(args, options);
      // Never replace a known container, even if the SQLite intent was lost.
      if (mode === "cleanup" || existingId !== undefined) unknown();
      const result = await runDocker(["create", "--init", "--security-opt", "no-new-privileges", ...args.slice(1)], options);
      created = result.exitCode === 0 && !result.timedOut;
      return result;
    }
  });
  const capsule = new Capsule({ adapter, sandboxStatePath, policy: { network: { mode: "none" } } });
  const sandbox = await capsule.sandbox
    .create({
      image,
      cwd,
      name: "capsule-pi-" + key,
      idempotencyKey: "pi:" + key,
      labels: { "capsule.pi.key": key, "capsule.pi.profile": "init-nnp-v1" },
      timeoutMs: 30_000
    })
    .catch((error) => {
      if (existingId !== undefined && error instanceof UnknownOutcomeError) unknown();
      throw error;
    });
  const id = sandbox.handle.id;
  if (!digest.test(id) || (existingId !== undefined && id !== existingId)) unknown();

  return { sandbox, created, id, daemon };
}

// Cleanup must also work with an unusable daemon or a surviving background
// process. Require the original SQLite claim and Capsule's full observation.
export async function destroyDocker(options: DockerOptions): Promise<void> {
  validate(options);
  const { key, sandboxStatePath, existingId } = options;
  const state = lstatSync(sandboxStatePath, { throwIfNoEntry: false });
  if (state && !state.isFile()) unknown();
  if (!state || !(await sandboxIntentOwner(sandboxStatePath, "pi:" + key))) {
    if (existingId !== undefined) unknown();
    return;
  }
  const { sandbox } = await owned(options, "cleanup");
  await sandbox.destroy();
}

export async function dockerBackend(options: DockerOptions) {
  validate(options);
  const { key, existingId } = options;
  const { sandbox, created, id, daemon } = await owned(options, "open");
  if (!daemon) unknown();
  const { binary, hash, file } = daemon;
  // Pi reconnects lazily after transport failure. Require a fresh ownership
  // and idle check through openWorkspace before starting another daemon.
  let started = false;
  const connection = new Connection({
    command: async () => {
      if (started) unknown();
      started = true;
      return ["docker", "exec", "-i", "--user", "1000:1000", "--env", "HOME=/home/node", id, "/bin/sh", "-c", launch, "pi-env", file, hash];
    }
  });
  const close = () => connection.close();
  try {
    const status = await assertIdle(id, file);
    if (status === "install") await checked(["cp", binary, id + ":" + file]);
    await connection.info();
    return {
      env: new RemoteExecutionEnv({ connection, id: "capsule:" + key, cwd, shellPath: "/bin/bash" }),
      sandboxId: id,
      close,
      async quiesce() {
        await close();
        await assertIdle(id);
      },
      async destroy() {
        await close();
        await sandbox.destroy();
      }
    };
  } catch (error) {
    await close();
    if (created) {
      await sandbox.destroy();
      throw new ProvisioningRolledBack("Docker setup failed. New sandbox removed.");
    }
    throw error;
  }
}
