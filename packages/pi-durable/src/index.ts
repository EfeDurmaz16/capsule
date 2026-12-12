import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { dockerBackend, destroyDocker, preflightDocker } from "./docker.js";
import { cloudBackend, destroyCloud, preflightCloud } from "./cloud.js";
import { daytonaBackend, destroyDaytona, preflightDaytona } from "./daytona.js";
import { restore, snapshot } from "./snapshot.js";
import { acquire, ProvisioningRolledBack, target, type Identity, type Slot, type Target, type WorkspaceOptions } from "./state.js";

export { restore, restoreBatch, snapshot, type WorkspaceSnapshot } from "./snapshot.js";
export type { Identity, Target, WorkspaceOptions } from "./state.js";

function secret(lease: Lease, provider: "e2b" | "daytona") {
  try {
    const value = lease.apiKey ? lease.apiKey(provider) : process.env[provider === "e2b" ? "E2B_API_KEY" : "DAYTONA_API_KEY"];
    if (typeof value === "string" && value.trim()) return value;
  } catch {
    // Keep host credential manager errors private.
  }
  throw new Error(provider === "e2b" ? "E2B_API_KEY required" : "DAYTONA_API_KEY required");
}

async function preflight(lease: Lease, { provider, image }: Required<Target>) {
  if (provider === "docker") await preflightDocker(image);
  else if (provider === "e2b") preflightCloud(image, secret(lease, provider));
  else {
    preflightDaytona(image);
    secret(lease, provider);
  }
}

interface Backend {
  env: ExecutionEnv;
  sandboxId: string;
  close(): Promise<void>;
  destroy(): Promise<void>;
  quiesce?(): Promise<void>;
}
type Lease = ReturnType<typeof acquire>;
async function connect(lease: Lease, slot: Slot): Promise<Backend> {
  const params = lease.params(slot);
  let handle: Backend;
  try {
    if (slot.provider === "docker") handle = await dockerBackend(params);
    else if (slot.provider === "e2b") handle = await cloudBackend({ ...params, apiKey: secret(lease, slot.provider) });
    else if (slot.provider === "daytona") handle = await daytonaBackend({ ...params, apiKey: secret(lease, slot.provider) });
    else throw new Error("Unknown workspace provider");
  } catch (error) {
    if (error instanceof ProvisioningRolledBack && !slot.sandboxId) {
      if (lease.state.pending === slot) delete lease.state.pending;
      if (lease.state.active === slot) delete lease.state.active;
      lease.save();
    }
    throw error;
  }
  if (!handle.sandboxId || (slot.sandboxId && slot.sandboxId !== handle.sandboxId)) {
    await handle.close();
    throw new Error("Sandbox identity changed. Command outcome unknown.");
  }
  slot.sandboxId = handle.sandboxId;
  return handle;
}

export interface Workspace {
  readonly env: ExecutionEnv;
  readonly sandboxId: string;
  /** Pass directly to Harness.open for a single authorized conversation. */
  environment(request: { conversationId: string | number }): ExecutionEnv;
  close(): Promise<void>;
  destroy(): Promise<void>;
}

function current(lease: Lease, options: WorkspaceOptions) {
  const desired = target(options);
  const active = lease.state.active;
  if (active && (active.provider !== desired.provider || active.image !== desired.image)) throw new Error("Workspace target changed. Use migrateWorkspace.");
  return active;
}

export async function openWorkspace(options: WorkspaceOptions): Promise<Workspace> {
  const { conversationId } = options;
  const lease = acquire(options);
  const { state, save, release } = lease;
  let backend: Backend | undefined;
  try {
    let slot = current(lease, options);
    if (!slot) {
      const desired = target(options);
      await preflight(lease, desired);
      slot = state.active = { ...desired, generation: state.next++ };
      save();
    }
    const handle = (backend = await connect(lease, slot));
    state.touched = Date.now();
    save();
    let ending: Promise<void> | undefined;
    let destroying = false;
    function finish(destroy: boolean) {
      if (ending) {
        if (destroy && !destroying) return Promise.reject(new Error("Lease closed. Use cleanupWorkspace for idle workspaces."));
        return ending;
      }
      destroying = destroy;
      ending = (async () => {
        try {
          if (destroy) {
            await handle.destroy();
            delete state.active;
          } else await handle.close();
          state.touched = Date.now();
          save();
        } finally {
          release();
        }
      })();
      return ending;
    }
    return {
      env: handle.env,
      sandboxId: handle.sandboxId,
      environment(request) {
        if (ending || String(request.conversationId) !== conversationId) throw new Error("Workspace lease or conversation mismatch");
        return handle.env;
      },
      close: () => finish(false),
      destroy: () => finish(true)
    };
  } catch (error) {
    try {
      await backend?.close();
    } finally {
      release();
    }
    throw error;
  }
}

async function discard(lease: Lease, which: "pending" | "retired" | "active") {
  const slot = lease.state[which];
  if (!slot) return;
  const params = lease.params(slot);
  if (slot.provider === "docker") await destroyDocker(params);
  else if (slot.provider === "e2b") await destroyCloud({ ...params, apiKey: secret(lease, slot.provider) });
  else if (slot.provider === "daytona") await destroyDaytona({ ...params, apiKey: secret(lease, slot.provider) });
  else throw new Error("Unknown cleanup provider");
  delete lease.state[which];
  lease.save();
}

/** Run periodically for known conversations. A live writer always blocks cleanup. */
export async function cleanupWorkspace(options: Identity, idleMs?: number) {
  if (idleMs !== undefined && (!Number.isSafeInteger(idleMs) || idleMs < 0)) throw new Error("Invalid idle duration");
  const lease = acquire(options);
  try {
    await discard(lease, "pending");
    await discard(lease, "retired");
    if (idleMs !== undefined && Date.now() - lease.state.touched >= idleMs) await discard(lease, "active");
    return Boolean(lease.state.active);
  } finally {
    lease.release();
  }
}

export function workspaceStatus(options: Identity) {
  const { state, release } = acquire(options);
  try {
    return {
      provider: state.active?.provider,
      sandboxId: state.active?.sandboxId,
      lastUsed: state.touched,
      cleanupPending: Boolean(state.retired || state.pending)
    };
  } finally {
    release();
  }
}

/** Call after closing the writer. Only the committed route can serve new tool calls. */
export async function migrateWorkspace(options: WorkspaceOptions, destination: Target, paths: readonly string[]) {
  const desired = target(destination);
  const lease = acquire(options);
  const { state, save, release } = lease;
  let from: Backend | undefined, to: Backend | undefined;
  try {
    const active = current(lease, options);
    if (!active?.sandboxId || active.provider !== "docker") throw new Error("Migration requires an existing, quiesceable Docker workspace");
    if (state.pending || state.retired) throw new Error("Run cleanupWorkspace before another migration");
    await preflight(lease, desired);
    from = await connect(lease, active);
    if (!from.quiesce) throw new Error("Cannot exclude old writers");
    await from.quiesce();
    from = await connect(lease, active);
    const data = await snapshot(from.env, paths);
    await from.close();
    const candidate: Slot = { ...desired, generation: state.next++ };
    state.pending = candidate;
    save();
    to = await connect(lease, candidate);
    save();
    try {
      await restore(to.env, data);
      await to.close();
    } catch (error) {
      await to.destroy();
      delete state.pending;
      save();
      throw error;
    }
    state.retired = active;
    state.active = candidate;
    delete state.pending;
    state.touched = Date.now();
    save();
    // Once committed, cleanup failure must never report a rolled-back migration.
    let cleanupPending = false;
    try {
      await discard(lease, "retired");
    } catch {
      cleanupPending = true;
    }
    return { sandboxId: to.sandboxId, sha256: data.sha256, cleanupPending };
  } finally {
    try {
      await Promise.allSettled([from?.close(), to?.close()]);
    } finally {
      release();
    }
  }
}
