# Adaptive Vercel worker capacity

`adaptiveWorkerPool` wraps the bridge's [Vercel pool](../packages/bridge-worker/src/vercel-worker-pool.ts). One scheduler owns one controller for a fixed tenant, image and provider scope. Constructing it starts no timer and creates no workers. An explicit checkout can incur provider costs. Predictive creates require a separate opt-in.

## Connect a trusted scheduler

The scheduler supplies authenticated tenant and execution identities. Allocate a unique execution ID for each isolation boundary, including changes in credentials or policy. Bind a dedicated pool owner to that tenant and retain its local SQLite file. Keep provider credentials and sandbox access inside the scheduler.

```ts
import { adaptiveWorkerPool, vercelWorkerPool, type AdaptiveCheckout } from "@capsule-sdk/bridge-worker";

const tenant = "build-team";
const pool = vercelWorkerPool({
  owner: tenant,
  binding: { account: process.env.VERCEL_TEAM_ID!, project: process.env.VERCEL_PROJECT_ID! },
  token: process.env.VERCEL_TOKEN!,
  statePath: "./state/build-team.sqlite"
});
const workers = adaptiveWorkerPool(pool, {
  tenant,
  image: process.env.WORKER_IMAGE!,
  maxWorkers: 3,
  ttlMs: 10 * 60_000,
  windowMs: 60_000,
  idleMs: 15_000
});

// Explicit opt-in to speculative creates. Omit prewarm for cleanup only.
workers.start({ intervalMs: 5_000, prewarm: true });

export async function runStep(
  identity: { tenant: string; execution: string },
  run: (worker: Pick<Extract<AdaptiveCheckout, { status: "ready" }>, "id" | "expiresAtMs" | "source">) => Promise<"finished" | "quiescent">
) {
  const lease = await workers.acquire(identity);
  if (lease.status !== "ready") return lease.status;
  let reuse = false;
  try {
    const result = await run({ id: lease.id, expiresAtMs: lease.expiresAtMs, source: lease.source });
    reuse = result === "quiescent";
    return result;
  } finally {
    await lease.release({ reuse });
  }
}

export async function shutdown() {
  const state = await workers.close();
  if (state.total > 0) throw new Error("Worker cleanup still outstanding.");
}
```

Return `quiescent` only after the caller has fenced previous access, all processes have finished and the same execution can safely retain its workspace. Default release drains the sandbox. On continuation, inspect `lease.source` if the next step needs existing files. Only `reused` confirms the same live lease. Restore a verified checkpoint on a fresh worker before continuing stateful work.

## What one pass does

1. A successful fresh checkout contributes one sample. Keep at most the latest `maxWorkers` distinct execution IDs. Parked reuses and repeated attempts for a retained sample add no demand. A sample's weight falls linearly from one to zero over `windowMs`. Round the sum up to estimate the desired number of unassigned spares.
2. With the example settings, three simultaneous samples predict three spares, two after 20 seconds, one after 40 seconds and zero after a minute. Active, parked, pending and draining leases all count against the same limit. Each sample funds at most one speculative create key. A delayed allocation retains its original request.
3. A new execution can claim only a never-assigned spare or a fresh allocation. A parked lease can resume only for its original tenant and execution. The pool verifies ownership and provider session before checkout. Reuse never extends the original TTL.
4. Close surplus idle spares oldest first after `idleMs`. Parked and abandoned pending checkouts age out after the same grace period. Expiry overrides idle grace. The controller never evicts an active checkout. The provider TTL still applies.

Use `reconcile({ prewarm: true })` for one predictive pass, or `reconcile()` for cleanup. The optional loop waits a full interval after each pass and does not keep Node alive. `stop()` stops scheduling. `close()` also blocks admissions and drains idle leases. Stop accepting jobs and await active releases before shutdown. Check `snapshot()` for counts, target, warm hits, reuses and failures.

## Recovery limits

- A 401 or 403 response to the sole sandbox creation request retires that key and frees its slot. Direct `pool.provision()` surfaces the refusal. The pool's `reconcile()`, `observe()` and `release()` report `{ status: "absent", reason: "never_started" }` for a retired, unsubmitted lease or this confirmed refusal. A later read or delete refusal cannot settle an uncertain creation. A verified deletion of a previously observed sandbox reports `absent` without that reason.
- `busy` means capacity or the execution is occupied. `pending` grants no access. Retry with backoff and the same identity. A lost allocation reply keeps the same key while pending. A failed delete keeps capacity occupied until the pool verifies absence. Repeat `close()` or `reconcile()` to retry outstanding drains.
- The controller serializes decisions and provider calls in one process. Its cap and affinity map are local. After a process crash, never adopt a previous execution's sandbox from its name. Keep the durable pool database, inspect `pool.sweep()`, and use `pool.sweep({ apply: true })` to drain expired or draining leases. Process all cursor pages. Account for unexpired leases before restarting allocation. Use provider quotas for a fleet-wide cap.
- Local tests exercise simulated time and the real SQLite pool through a fake HTTP transport. They do not measure live latency, savings or multi-process enforcement.

```sh
pnpm exec vitest run packages/bridge-worker/src/adaptive.test.ts packages/bridge-worker/src/vercel-worker-pool.test.ts
```
