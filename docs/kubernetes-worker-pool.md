# Reconcile Kubernetes workers

Use `kubernetesWorkerPool` when an external scheduler owns job admission and a worker image already knows how to connect to that scheduler. This helper manages individual Pods through the supplied Kubernetes client. It has no background process, implicit kubeconfig lookup, Fabric enrollment or delegated credentials.

Provide one dedicated ConfigMap per pool. Record its UID when provisioning it. Run a single writer with a stable namespace and owner identity. Use a dedicated namespace and trusted admission controls. Grant only ConfigMap get and Pod list, create, patch and delete. Limit writes to pool Pods, labels and owner references to the controller. Labels and owner references alone cannot authenticate a writer. Apply namespace quotas, default resource limits and network policies separately.

```ts
import { kubernetesWorkerPool } from "@capsule-sdk/kubernetes";
import type { CoreV1Api } from "@kubernetes/client-node";

function workers(client: CoreV1Api, uid: string, image: string) {
  return kubernetesWorkerPool({
    client,
    namespace: "builds",
    owner: { name: "fleet", uid },
    image, // immutable repository@sha256 digest
    readinessPort: 8080
  });
}
```

Call `await pool.reconcile(desired, drainedUids)` on each scheduler tick. The worker must run as a nonroot user and open the TCP port when ready. Capsule disables service account token mounting and drops Linux capabilities. Each tick reads the ConfigMap and a bounded Pod list, then makes at most one change. The target range is 0 through 100. Use a small initial count and back off on errors.

| Observed state | Scheduler action                                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| pending        | Wait for Running and the Pod Ready condition.                                                                                               |
| ready          | Admit work only after checking worker registration and UID.                                                                                 |
| cordoning      | Stop routing new work. Capsule persists one drain label per tick.                                                                           |
| draining       | Permanently fence that Pod UID and let current work finish or recover it. Pass its UID in the next call only after no active grants remain. |
| terminating    | Wait for independent observation of absence.                                                                                                |

The returned workers are observed **before** the reported mutation. A successful create or delete still needs another tick. A persisted drain stays in force if demand rises again. A changed image or readiness port also drains affected workers, so plan capacity separately before changing the template. Failed or completed Pods still require a drain acknowledgment. A new Pod with the same name has a different UID.

After an error, repeat reconciliation against the current desired count. A lost response may hide an accepted mutation. Deterministic slot names prevent duplicate creates, and patch and delete check both UID and resource version. A conflict requires a fresh observation. The default deadline is 15 seconds. A kubeconfig exec plugin can outlive the deadline. Partial lists and mismatched ownership stop the tick.

To shut down, reconcile zero until the action is stable and the inventory is empty. Keep the owner ConfigMap until then. Removing it early can trigger Kubernetes garbage collection outside the drain protocol. External eviction or namespace deletion also bypasses that protocol.

Run `pnpm exec vitest run packages/kubernetes/src/worker-pool.test.ts` for local checks using the installed Kubernetes SDK against an in-memory HTTP fixture. They do not start a cluster or contact a provider.

## Roll a worker image

Use a single writer and keep the worker count fixed for the rollout. Reserve one extra Pod of quota. Begin with a stable pool of 1 to 99 workers. Both images must be pinned by digest and use the same readiness port.

```ts
// On each tick, get fresh UID sets from the scheduler.
const next = workers(client, uid, nextImage);
const result = await next.rollout(10, currentImage, registeredUids, drainedUids);
```

Use only `rollout` during the change. Ordinary `reconcile` treats the previous image as drift and would bypass the availability guard. Keep reporting the old workers as registered while they serve traffic. Count a new UID as registered only after its scheduler handshake and any application health checks. Kubernetes must also report Ready. A UID in `drainedUids` is a permanent scheduling fence and a confirmation of zero active jobs.

The first tick creates one extra worker. Once all other slots are ready, Capsule cordons one old worker. It waits for the exact UID to drain and disappear, then fills that slot with the new image. It waits for readiness again before moving on. After all ordinary slots have changed, the spare follows the same drain protocol. Resume ordinary reconciliation when the action is `stable`.

If the spare fails before the first cordon, all original workers stay in service. A failed replacement in a regular slot blocks further cordons. To roll back, keep the same owner and count, and reverse the images on subsequent ticks:

```ts
const original = workers(client, uid, currentImage);
await original.rollout(10, nextImage, registeredUids, drainedUids);
```

Rollback is explicit. The scheduler decides when a pending worker has taken too long. A cordon already persisted stays in effect across a restart or rollback. The controller finishes that drain after acknowledgment. It never force deletes a busy Pod. Readiness is observed before cordon, so external failures can still reduce capacity. Multiple concurrent failures can stall a rollout and require operator recovery. This updates worker Pods, not node operating systems.
