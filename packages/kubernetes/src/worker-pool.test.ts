// Exercise the installed client, including media types, encoded selectors and DeleteOptions.
import * as k8s from "@kubernetes/client-node";
import { expect, it } from "vitest";
import { kubernetesWorkerPool } from "./index.js";

const namespace = "builds";
const owner = { name: "fleet", uid: "owner-1" };
const image = "registry.test/runner@sha256:" + "a".repeat(64);
function fixture() {
  const pods: k8s.V1Pod[] = [];
  const control = { uid: owner.uid, lost: false, conflict: false, partial: false, hang: false };
  const requests: string[] = [];
  let uid = 0;
  const reply = (body: unknown, status = 200) =>
    new k8s.ResponseContext(
      status,
      { "content-type": "application/json" },
      { text: async () => JSON.stringify(body), binary: async () => Buffer.from(JSON.stringify(body)) }
    );
  async function respond(request: k8s.RequestContext) {
    const url = new URL(request.getUrl());
    const method = request.getHttpMethod();
    requests.push(method + " " + url.pathname);
    expect(request.getSignal()).toBeInstanceOf(AbortSignal);
    if (control.hang)
      return await new Promise<k8s.ResponseContext>((_, reject) => request.getSignal()?.addEventListener("abort", () => reject(new Error("aborted"))));
    if (url.pathname === "/api/v1/namespaces/builds/configmaps/fleet")
      return reply({ kind: "ConfigMap", metadata: { namespace, name: owner.name, uid: control.uid } });
    const path = "/api/v1/namespaces/builds/pods";
    if (method === "GET") {
      expect(url.pathname).toBe(path);
      expect(url.searchParams.get("labelSelector")).toBe("capsule.dev/worker-owner=owner-1");
      expect(url.searchParams.get("limit")).toBe("101");
      return reply({ kind: "PodList", metadata: control.partial ? { continue: "more" } : {}, items: pods });
    }
    const body: unknown = JSON.parse(String(request.getBody()));
    if (method === "POST") {
      expect(url.pathname).toBe(path);
      const pod = body as k8s.V1Pod;
      if (!pod.metadata?.name) throw new Error("missing pod name");
      if (pods.some((p) => p.metadata?.name === pod.metadata?.name)) return reply({ message: "exists" }, 409);
      pod.metadata.uid = "pod-" + ++uid;
      pod.metadata.resourceVersion = "1";
      pods.push(pod);
      if (control.lost) throw new Error("lost response");
      return reply(body, 201);
    }
    const p = pods.find((p) => path + "/" + p.metadata?.name === url.pathname);
    if (!p?.metadata || !p.metadata.labels) throw new Error("unrecognized pod");
    const meta = p.metadata;
    if (method === "PATCH") {
      expect(request.getHeaders()["Content-Type"] ?? request.getHeaders()["content-type"]).toBe("application/json-patch+json");
      expect(body).toEqual([
        { op: "test", path: "/metadata/uid", value: meta.uid },
        { op: "test", path: "/metadata/resourceVersion", value: meta.resourceVersion },
        { op: "add", path: "/metadata/labels/capsule.dev~1draining", value: "true" }
      ]);
      meta.labels!["capsule.dev/draining"] = "true";
      meta.resourceVersion = "2";
      return reply(p);
    }
    expect(method).toBe("DELETE");
    expect(body).toEqual({ preconditions: { uid: meta.uid, resourceVersion: meta.resourceVersion } });
    if (control.conflict) return reply({ message: "precondition failed" }, 409);
    meta.deletionTimestamp = new Date();
    return reply(p);
  }
  const client = new k8s.CoreV1Api(
    k8s.createConfiguration({
      baseServer: new k8s.ServerConfiguration("https://kubernetes.test", {}),
      httpApi: { send: (request) => new k8s.Observable(respond(request)) }
    })
  );
  const options = { client, namespace, owner, image, readinessPort: 8080 };
  return { pods, control, requests, options, pool: kubernetesWorkerPool(options) };
}

it("grows one slot per tick and reports only observed Ready pods", async () => {
  const { pool, pods, requests } = fixture();
  expect(await pool.reconcile(2)).toEqual({ workers: [], action: "create", target: "capsule-owner-1-0" });
  expect(pods[0].spec).toMatchObject({
    automountServiceAccountToken: false,
    securityContext: { runAsNonRoot: true },
    containers: [{ image, readinessProbe: { tcpSocket: { port: 8080 } } }]
  });
  expect(await pool.reconcile(2)).toMatchObject({ action: "create", target: "capsule-owner-1-1" });
  pods[0].status = { phase: "Running", conditions: [{ type: "Ready", status: "True" }] };
  pods[1].status = { phase: "Running" };
  expect(await pool.reconcile(2)).toMatchObject({ action: "wait", workers: [{ state: "ready" }, { state: "pending" }] });
  pods[1].status = pods[0].status;
  expect((await pool.reconcile(2)).action).toBe("stable");
  expect(requests.filter((r) => r.startsWith("POST"))).toHaveLength(2);
});
it("persists drain across restart and demand reversal, requires precise acknowledgment, waits for absence", async () => {
  const { pool, pods, options } = fixture();
  await pool.reconcile(1);
  expect(await pool.reconcile(0, ["pod-1"])).toMatchObject({ action: "cordon", workers: [{ state: "cordoning" }] });
  const replacement = kubernetesWorkerPool(options);
  expect(await replacement.reconcile(1, ["pod-2"])).toMatchObject({ action: "wait", workers: [{ state: "draining", uid: "pod-1" }] });
  expect((await replacement.reconcile(1, ["pod-1"])).action).toBe("delete");
  expect(await replacement.reconcile(1, ["pod-1"])).toMatchObject({ action: "wait", workers: [{ state: "terminating" }] });
  pods.pop();
  expect((await replacement.reconcile(1)).action).toBe("create");
  await replacement.reconcile(0);
  expect((await replacement.reconcile(0, ["pod-1"])).action).toBe("wait");
  await replacement.reconcile(0, ["pod-2"]);
  pods.pop();
  expect(await replacement.reconcile(0)).toEqual({ workers: [], action: "stable" });
});
it("recovers a lost create response and propagates a delete conflict without force", async () => {
  const { control, options, pool, pods } = fixture();
  control.lost = true;
  await expect(pool.reconcile(1)).rejects.toThrow("lost response");
  const next = kubernetesWorkerPool(options);
  expect((await next.reconcile(1)).action).toBe("wait");
  expect(pods).toHaveLength(1);
  pods[0].status = { phase: "Failed" };
  expect((await next.reconcile(1)).action).toBe("cordon");
  control.conflict = true;
  await expect(next.reconcile(1, ["pod-1"])).rejects.toMatchObject({ code: 409 });
  expect(pods[0].metadata?.deletionTimestamp).toBeUndefined();
});
it("fails before mutation on partial inventory, altered owner reference or replaced ConfigMap", async () => {
  const { pool, pods, control, requests } = fixture();
  await pool.reconcile(1);
  control.partial = true;
  await expect(pool.reconcile(2)).rejects.toThrow("inventory");
  control.partial = false;
  pods[0].metadata!.ownerReferences![0].uid = "other";
  await expect(pool.reconcile(0)).rejects.toThrow("ownership");
  control.uid = "changed";
  await expect(pool.reconcile(2)).rejects.toThrow("ConfigMap");
  expect(requests.filter((r) => !r.startsWith("GET"))).toHaveLength(1);
});
it("times out a stalled owner read with no provider mutation", async () => {
  const { options, control, requests } = fixture();
  control.hang = true;
  await expect(kubernetesWorkerPool({ ...options, deadlineMs: 25 }).reconcile(1)).rejects.toThrow("deadline");
  expect(requests).toHaveLength(1);
});
it("rejects unsafe pool bounds and mutable images without touching the API", async () => {
  const { pool, options, requests } = fixture();
  expect(() => kubernetesWorkerPool({ ...options, image: "test:latest" })).toThrow("digest");
  for (const n of [-1, 0.3, 101, NaN]) await expect(pool.reconcile(n)).rejects.toThrow("0 to 100");
  expect(requests).toEqual([]);
});

it("fills only the missing ordinal and never counts a terminating slot as free", async () => {
  const { pool, pods } = fixture();
  for (let n = 0; n < 3; n++) await pool.reconcile(3);
  pods[1].metadata!.deletionTimestamp = new Date();
  expect((await pool.reconcile(3)).action).toBe("wait");
  pods.splice(1, 1);
  expect(await pool.reconcile(3)).toMatchObject({ action: "create", target: "capsule-owner-1-1" });
  expect(pods).toHaveLength(3);
});

it("withdraws a ready worker on image drift before requesting drain", async () => {
  const { pool, pods, options } = fixture();
  await pool.reconcile(1);
  pods[0].status = { phase: "Running", conditions: [{ type: "Ready", status: "True" }] };
  const replacement = kubernetesWorkerPool({ ...options, image: "worker@sha256:" + "b".repeat(64) });
  expect(await replacement.reconcile(1)).toMatchObject({ action: "cordon", workers: [{ state: "cordoning" }] });
  expect(await replacement.reconcile(1)).toMatchObject({ action: "wait", workers: [{ state: "draining" }] });
});

const nextImage = "registry.test/runner@sha256:" + "b".repeat(64);
const online = { phase: "Running", conditions: [{ type: "Ready", status: "True" }] };
async function startRoll() {
  const f = fixture();
  await f.pool.reconcile(2);
  await f.pool.reconcile(2);
  for (const pod of f.pods) pod.status = online;
  const replacement = () => kubernetesWorkerPool({ ...f.options, image: nextImage });
  const registered = () => f.pods.map((p) => p.metadata!.uid!);
  const tick = (drained: string[] = []) => replacement().rollout(2, image, registered(), drained);
  return { ...f, replacement, registered, tick };
}

it("uses one spare and waits for scheduler registration and exact drain acknowledgment on every restart", async () => {
  const { pods, tick, replacement, requests } = await startRoll();
  expect(await tick()).toMatchObject({ action: "create", target: "capsule-owner-1-2" });
  expect((await tick()).action).toBe("wait");
  pods[2].status = online;
  expect((await replacement().rollout(2, image, ["pod-1", "pod-2"])).action).toBe("wait");
  for (const uid of ["pod-1", "pod-2", "pod-3"]) {
    expect(pods).toHaveLength(3);
    const victim = pods.find((p) => p.metadata!.uid === uid)!;
    const before = await tick();
    expect(before).toMatchObject({ action: "cordon", target: victim.metadata!.name });
    expect(before.workers.filter((w) => w.state === "ready")).toHaveLength(2);
    expect((await tick(["another-pod"])).action).toBe("wait");
    expect((await tick([uid])).action).toBe("delete");
    expect((await tick([uid])).action).toBe("wait");
    pods.splice(pods.indexOf(victim), 1);
    if (uid !== "pod-3") {
      expect((await tick()).action).toBe("create");
      expect((await tick()).action).toBe("wait");
      pods[2].status = online;
    }
  }
  expect((await tick()).action).toBe("stable");
  expect(pods.map((p) => p.spec!.containers[0].image)).toEqual([nextImage, nextImage]);
  expect(requests.filter((r) => r.startsWith("DELETE"))).toHaveLength(3);
});

it("keeps both originals on a failed surge, then rolls back only the failed UID after acknowledgment", async () => {
  const { pool, pods, control, tick, registered } = await startRoll();
  control.lost = true;
  await expect(tick()).rejects.toThrow("lost response");
  pods[2].status = { phase: "Failed" };
  expect((await tick()).action).toBe("wait");
  expect(pods).toHaveLength(3);
  const rollback = (drained: string[] = []) => pool.rollout(2, nextImage, registered(), drained);
  expect(await rollback()).toMatchObject({ action: "cordon", target: "capsule-owner-1-2" });
  expect((await rollback(["pod-2"])).action).toBe("wait");
  control.conflict = true;
  await expect(rollback(["pod-3"])).rejects.toMatchObject({ code: 409 });
  control.conflict = false;
  expect((await rollback(["pod-3"])).action).toBe("delete");
  pods.pop();
  expect((await rollback()).action).toBe("stable");
  expect(pods.map((p) => p.metadata!.uid)).toEqual(["pod-1", "pod-2"]);
});

it("rolls back a failed normal slot without removing the ready spare first", async () => {
  const { pool, pods, tick, registered } = await startRoll();
  await tick();
  pods[2].status = online;
  await tick();
  await tick(["pod-1"]);
  pods.shift();
  await tick();
  pods[2].status = { phase: "Failed" };
  expect((await tick()).action).toBe("wait");
  const rollback = (drained: string[] = []) => pool.rollout(2, nextImage, registered(), drained);
  expect(await rollback()).toMatchObject({ action: "cordon", target: "capsule-owner-1-0" });
  expect((await rollback(["pod-4"])).action).toBe("delete");
  pods.pop();
  expect((await rollback()).action).toBe("create");
  expect(pods[2].spec!.containers[0].image).toBe(image);
  expect((await rollback()).action).toBe("wait");
  pods[2].status = online;
  expect(await rollback()).toMatchObject({ action: "cordon", target: "capsule-owner-1-2" });
});

it("rejects foreign inventory and unapproved revisions before any rollout mutation", async () => {
  const { pods, tick, replacement, requests } = await startRoll();
  await expect(replacement().rollout(100, image, [])).rejects.toThrow("surge");
  await expect(replacement().rollout(2, "runner:latest", [])).rejects.toThrow("pinned");
  pods[0].spec!.containers[0].image = "registry.test/foreign@sha256:" + "c".repeat(64);
  await expect(tick()).rejects.toThrow("Unexpected rollout");
  pods[0].metadata!.ownerReferences![0].uid = "other";
  await expect(tick()).rejects.toThrow("ownership");
  expect(requests.filter((r) => !r.startsWith("GET"))).toHaveLength(2);
});
