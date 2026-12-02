import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test, vi } from "vitest";
import { dockerWorkerPool } from "./worker-lease.js";

test("recovers a lost start response and drains the owned worker after expiry", async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "capsule-worker-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const options = { sandboxStatePath: join(dir, "state.sqlite"), engineId: "engine" };
  const id = "a".repeat(64);
  const sandbox = { name: "worker", image: "worker@sha256:" + "b".repeat(64), idempotencyKey: "create-key" };
  const request = { sandbox, requestedAtMs: Date.now(), ttlMs: 60_000 };
  let present = false;
  let owner = "";
  let creates = 0;
  const runner = async (args: string[]) => {
    let stdout = "";
    switch (args[0]) {
      case "info":
        stdout = "engine";
        break;
      case "create":
        creates++;
        present = true;
        owner = args.find((arg) => arg.startsWith("capsule_sandbox_owner="))!.split("=")[1]!;
        stdout = id;
        break;
      case "start":
        return { exitCode: 1, timedOut: true, stdout, stderr: "lost response" };
      case "ps":
        expect(args).toContain(`label=capsule_sandbox_owner=${owner}`);
        stdout = present ? id : "";
        break;
      case "inspect":
        stdout = args.includes("{{.Created}}") ? "2026-01-01" : JSON.stringify([id, "/worker", sandbox.image, "running", "2026-01-01", owner]);
        break;
      case "rm":
        expect(args).toEqual(["rm", "-f", id]);
        present = false;
        break;
      default:
        throw new Error("Unexpected Docker command");
    }
    return { stdout, stderr: "", exitCode: 0 };
  };
  const client = () => dockerWorkerPool(options, { runner, checkAvailable: async () => true });
  await expect(client().provision(request)).rejects.toThrow(/timed out/);
  await expect(client().provision(request)).resolves.toEqual({ status: "observed", id, expiresAtMs: request.requestedAtMs + request.ttlMs });
  await expect(client().release("wrong-key")).rejects.toThrow(/ownership/);
  await expect(dockerWorkerPool({ ...options, owner: { job: "other" } }, { runner }).release(sandbox.idempotencyKey)).rejects.toThrow(/ownership/);
  await expect(client().reconcile({ ...request, requestedAtMs: request.requestedAtMs - 120_000 })).rejects.toThrow(/expiry changed/);
  expect(present).toBe(true);
  const clock = vi.spyOn(Date, "now").mockReturnValue(request.requestedAtMs + request.ttlMs);
  onTestFinished(() => clock.mockRestore());
  await expect(client().provision(request)).rejects.toThrow(/expired/);
  await expect(client().reconcile(request)).resolves.toEqual({ status: "absent" });
  await expect(client().release(sandbox.idempotencyKey)).resolves.toEqual({ status: "absent" });
  await expect(client().release(sandbox.idempotencyKey)).resolves.toEqual({ status: "absent" });
  clock.mockReturnValue(request.requestedAtMs + 1);
  await expect(client().provision(request)).rejects.toThrow(/draining/);
  expect(creates).toBe(1);
});
