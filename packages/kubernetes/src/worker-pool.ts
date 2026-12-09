import { PatchStrategy, type CoreV1Api, type V1Pod } from "@kubernetes/client-node";
import { abortableRequest } from "./kubernetes-adapter.js";
import { isWorkloadImage } from "./workload-image.js";

const ownerLabel = "capsule.dev/worker-owner";
const drainingLabel = "capsule.dev/draining";
const maxWorkers = 100;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface KubernetesWorkerPoolOptions {
  client: Pick<CoreV1Api, "readNamespacedConfigMap" | "listNamespacedPod" | "createNamespacedPod" | "patchNamespacedPod" | "deleteNamespacedPod">;
  namespace: string;
  /** A dedicated ConfigMap in this namespace. One serialized reconciler per owner UID. */
  owner: { name: string; uid: string };
  image: string;
  readinessPort: number;
  deadlineMs?: number;
}

export interface KubernetesWorker {
  name: string;
  uid: string;
  state: "pending" | "ready" | "cordoning" | "draining" | "terminating";
}

export interface KubernetesWorkerPoolObservation {
  /** Pre-mutation snapshot. Only ready UIDs may receive new work. */
  workers: KubernetesWorker[];
  action: "create" | "cordon" | "delete" | "wait" | "stable";
  target?: string;
}

/** One bounded reconciliation per call. No background loop or implicit cluster selection. */
export function kubernetesWorkerPool(options: KubernetesWorkerPoolOptions) {
  const { client, namespace, image, readinessPort, deadlineMs = 15000 } = options;
  const { name: ownerName, uid: ownerUid } = options.owner;
  if (![namespace, ownerName, ownerUid].every((value) => typeof value === "string" && dnsLabel.test(value)) || ownerUid.length > 48)
    throw new Error("Expected a namespace and dedicated ConfigMap name and UID.");
  if (!isWorkloadImage(image) || !/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error("Pin the worker image by SHA-256 digest.");
  if (!Number.isInteger(readinessPort) || readinessPort < 1 || readinessPort > 65535) throw new Error("Invalid worker readiness port.");
  if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 120000) throw new Error("Invalid worker reconcile deadline.");
  const prefix = "capsule-" + ownerUid + "-";
  const owner = { apiVersion: "v1", kind: "ConfigMap", name: ownerName, uid: ownerUid, controller: true };
  function pod(name: string): V1Pod {
    return {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name, namespace, labels: { [ownerLabel]: ownerUid }, ownerReferences: [owner] },
      spec: {
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        restartPolicy: "Never",
        securityContext: { runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
        containers: [
          {
            name: "worker",
            image,
            readinessProbe: { tcpSocket: { port: readinessPort } },
            securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } }
          }
        ]
      }
    };
  }

  function inspect(item: V1Pod, desired: number) {
    const meta = item.metadata;
    const { name, uid, resourceVersion } = meta ?? {};
    const slot = Number(name?.slice(prefix.length));
    const ref = meta?.ownerReferences?.[0];
    const container = item.spec?.containers[0];
    if (
      !name ||
      !uid ||
      !resourceVersion ||
      meta?.namespace !== namespace ||
      !Number.isInteger(slot) ||
      slot < 0 ||
      slot >= maxWorkers ||
      name !== prefix + slot ||
      meta.labels?.[ownerLabel] !== ownerUid ||
      meta.ownerReferences?.length !== 1 ||
      ref?.apiVersion !== owner.apiVersion ||
      ref.kind !== owner.kind ||
      ref.name !== owner.name ||
      ref.uid !== owner.uid ||
      ref.controller !== true
    )
      throw new Error("Worker ownership or pod identity mismatch.");
    if (meta.labels[drainingLabel] !== undefined && meta.labels[drainingLabel] !== "true") throw new Error("Invalid worker drain marker.");
    const cordoned = meta.labels[drainingLabel] === "true";
    const terminal = item.status?.phase === "Failed" || item.status?.phase === "Succeeded";
    const drift = container?.name !== "worker" || container.image !== image || container.readinessProbe?.tcpSocket?.port !== readinessPort;
    const ready = item.status?.phase === "Running" && item.status.conditions?.some((condition) => condition.type === "Ready" && condition.status === "True");
    let state: KubernetesWorker["state"] = ready ? "ready" : "pending";
    if (terminal || drift || slot >= desired) state = "cordoning";
    if (cordoned) state = "draining";
    if (meta.deletionTimestamp) state = "terminating";
    return { slot, resourceVersion, worker: { name, uid, state } };
  }

  async function step(desired: number, drained: Set<string>, signal: AbortSignal): Promise<KubernetesWorkerPoolObservation> {
    const request = abortableRequest(signal);
    const config = await client.readNamespacedConfigMap({ namespace, name: ownerName }, request);
    const meta = config.metadata;
    if (meta?.name !== ownerName || meta.namespace !== namespace || meta.uid !== ownerUid || meta.deletionTimestamp)
      throw new Error("Worker pool ConfigMap changed or terminating.");
    signal.throwIfAborted();
    const list = await client.listNamespacedPod({ namespace, labelSelector: ownerLabel + "=" + ownerUid, limit: maxWorkers + 1 }, request);
    signal.throwIfAborted();
    if (list.metadata?._continue || list.metadata?.remainingItemCount || list.items.length > maxWorkers)
      throw new Error("Incomplete or oversized worker inventory.");
    const slots = list.items.map((item) => inspect(item, desired)).sort((a, b) => a.slot - b.slot);
    const workers = slots.map((s) => s.worker);
    if (new Set(workers.map((w) => w.uid)).size !== workers.length || new Set(workers.map((w) => w.name)).size !== workers.length)
      throw new Error("Duplicate worker inventory.");
    const retiring = slots.find((s) => s.worker.state === "draining" && drained.has(s.worker.uid));
    if (retiring) {
      const { name, uid } = retiring.worker;
      await client.deleteNamespacedPod({ namespace, name, body: { preconditions: { uid, resourceVersion: retiring.resourceVersion } } }, request);
      return { workers, action: "delete", target: name };
    }
    const next = slots.find((s) => s.worker.state === "cordoning");
    if (next) {
      const { name, uid } = next.worker;
      await client.patchNamespacedPod(
        {
          namespace,
          name,
          body: [
            { op: "test", path: "/metadata/uid", value: uid },
            { op: "test", path: "/metadata/resourceVersion", value: next.resourceVersion },
            { op: "add", path: "/metadata/labels/capsule.dev~1draining", value: "true" }
          ]
        },
        abortableRequest(signal, PatchStrategy.JsonPatch)
      );
      return { workers, action: "cordon", target: name };
    }
    if (slots.length < desired) {
      const missing = slots.findIndex((s, i) => s.slot !== i);
      const name = prefix + (missing === -1 ? slots.length : missing);
      await client.createNamespacedPod({ namespace, body: pod(name) }, request);
      return { workers, action: "create", target: name };
    }
    return { workers, action: workers.every((w) => w.state === "ready") ? "stable" : "wait" };
  }

  return {
    /** Pass only permanently fenced UIDs whose active jobs have drained. */
    async reconcile(desired: number, drainedUids: readonly string[] = []): Promise<KubernetesWorkerPoolObservation> {
      if (!Number.isInteger(desired) || desired < 0 || desired > maxWorkers) throw new Error("Expected 0 to 100 workers.");
      if (!Array.isArray(drainedUids) || drainedUids.length > maxWorkers || drainedUids.some((uid) => typeof uid !== "string" || !uid))
        throw new Error("Invalid drained worker UIDs.");
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error("Worker reconcile deadline expired. Observe again before assuming any effect.");
          controller.abort(error);
          reject(error);
        }, deadlineMs);
      });
      try {
        return await Promise.race([step(desired, new Set(drainedUids), controller.signal), deadline]);
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
