# Docker warm pools

Use a pool for one trusted tenant on one Docker Engine. Preload a trusted image by digest. The SDK creates containers with `--pull never` and `--network none`. The image needs a shell, `mkdir` and `sleep`. The pool refuses images that declare volumes to avoid leaving anonymous storage after release. Docker alone does not isolate hostile tenants.

```ts
import { dockerWarmPool } from "@capsule-sdk/docker";

const pool = dockerWarmPool({
  engineId, // trusted Docker Engine ID
  image, // e.g. busybox@sha256:<64 hex characters>
  tenant: "team1",
  sandboxStatePath: "./private/team1.sqlite",
  capacity: 4,
  ttlMs: 600_000
});

await pool.reconcile(2); // on startup and on each controller tick
const worker = await pool.acquire();
if (worker) {
  try {
    await runJob(worker.id, worker.expiresAtMs);
  } finally {
    await pool.release(worker.key);
  }
}
```

Run one controller loop with a target from zero through capacity (1 to 1,000 slots). Other clients on the same host can concurrently call `acquire` and `release` with the same configuration and private SQLite file. Keep the Docker context stable. Keep the file on a local filesystem with SQLite locking. Each pool requires its own file. The ceiling is per file. A changed tenant, engine, image, capacity, TTL or resource limit requires a new file after draining the previous pool.

- To require Linux resource limits, pass `{ sandboxLimits: { cpu: 0.25, memoryMb: 64, pids: 16 } }` as the second argument. This uses the full Docker recovery path to recheck cgroup v2 at checkout. The trusted image must include `/bin/cat`.
- A checkout consumes an unused idle container or reserves a cold start. At capacity it returns `undefined`. Keep the job queued. Every successful call gets an independent lease, even if the caller lost a previous response. The `warm` flag identifies idle hits.
- Before checkout, Capsule verifies the running container against its lease on the bound engine. A checked out container never returns to idle. Persist the opaque key to release it early. A retry of an already completed release has no effect.
- TTL starts at reservation and includes idle time. Check the returned deadline before starting a long job. Reconciliation removes expired containers, including abandoned checkouts. Keep ticking after failures and on restart. There is no background timer or automatic cleanup while the controller is down.
- `reconcile(0)` drains idle containers and keeps unexpired checkouts. A pending removal holds capacity until absence is verified. A create dispatched without a confirmed identity can remain unresolved even if Docker never received it. Keep the state file and investigate on the original engine. Never clear the ledger to force a retry.

## Measure checkout latency

Build the SDK and run against a trusted BusyBox digest already present on the local Engine.

```sh
pnpm --filter '@capsule-sdk/docker...' --workspace-concurrency=1 run build
node benchmarks/docker-warm-pool.mjs "$IMAGE"
```

The smoke test acquires batches of 1, 2 and 1 containers for each idle target policy. Cold keeps zero idle. Fixed targets two. Previous batch uses the last observed batch size as the next target. Each line includes individual checkout times, total reconciliation time and elapsed wall time including release. Prewarming moves work outside checkout and may increase total work. The smoke checks distinct IDs, writes a marker, checks for stale markers on each checkout and verifies cleanup by tenant label. Four checkouts per mode are too few for production percentiles.
