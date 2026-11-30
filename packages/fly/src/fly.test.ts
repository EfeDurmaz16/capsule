import manifest from "../package.json" with { type: "json" };
import { describe, expect, test } from "vitest";
import { AdapterExecutionError, Capsule, ProviderRateLimitError, runAdapterContract } from "@capsule-sdk/core";
import { FlyClient, fly, flyCapabilities } from "./index.js";

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? undefined : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

describe("fly adapter", () => {
  test("runs the shared adapter contract suite", async () => {
    await runAdapterContract(fly({ appName: "capsule-test", apiToken: "fly-token" }));
  });

  test("declares Fly machine and job capabilities honestly", () => {
    expect(flyCapabilities.machine?.create).toBe("native");
    expect(flyCapabilities.machine?.status).toBe("native");
    expect(flyCapabilities.machine?.start).toBe("native");
    expect(flyCapabilities.machine?.stop).toBe("native");
    expect(flyCapabilities.machine?.destroy).toBe("native");
    expect(flyCapabilities.job?.run).toBe("native");
    expect(flyCapabilities.job?.logs).toBe("unsupported");
  });

  test("creates a Fly Machine", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return response({ id: "fly-machine-1", name: "dev", state: "started", region: "iad" });
    }) as typeof fetch;
    const capsule = new Capsule({
      adapter: fly({ appName: "capsule-app", apiToken: "fly-token", fetch: fetchMock, memoryMb: 512, cpus: 1 }),
      receipts: true
    });

    const machine = await capsule.machine.create({
      name: "dev",
      image: "registry.example/app:latest",
      env: { NODE_ENV: "test" },
      idempotencyKey: "fly-machine-create-key",
      labels: { capsule_live_test: "true" }
    });

    expect(machine).toMatchObject({ id: "fly-machine-1", provider: "fly", status: "running" });
    expect(machine.receipt?.type).toBe("machine.create");
    expect(calls[0]?.url).toBe("https://api.machines.dev/v1/apps/capsule-app/machines");
    expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer fly-token" });
    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
      name: "dev",
      config: {
        image: "registry.example/app:latest",
        env: { NODE_ENV: "test" },
        metadata: {
          capsule_live_test: "true",
          capsule_operation_key: expect.any(String),
          capsule_operation_scope: "machine_create"
        },
        guest: { cpu_kind: "shared", cpus: 1, memory_mb: 512 }
      }
    });
    const createBody = JSON.parse(String(calls[0]?.init.body));
    expect(createBody.auto_destroy).toBeUndefined();
    expect(createBody.config.auto_destroy).toBeUndefined();
    expect(machine.receipt?.metadata).toMatchObject({
      providerApiVersion: "machines/v1",
      providerRegion: "iad",
      runtimeVersion: process.version,
      adapterVersion: manifest.version,
      labels: { capsule_live_test: "true" }
    });
  });

  test("runs a job as an auto-destroy Fly Machine", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return response({ id: "job-machine-1", name: "smoke", state: "created", region: "iad" }, 201);
    }) as typeof fetch;
    const capsule = new Capsule({ adapter: fly({ appName: "capsule-app", apiToken: "fly-token", fetch: fetchMock }), receipts: true });

    const run = await capsule.job.run({ name: "smoke", image: "node:22", command: ["node", "smoke.js"], resources: { memoryMb: 256, cpu: 1 } });

    expect(run).toMatchObject({ id: "job-machine-1", provider: "fly", status: "running" });
    expect(run.receipt?.type).toBe("job.run");
    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
      name: "smoke",
      config: {
        auto_destroy: true,
        image: "node:22",
        restart: { policy: "no" },
        processes: [{ cmd: ["node", "smoke.js"] }]
      }
    });
    expect(JSON.parse(String(calls[0]?.init.body))).not.toHaveProperty("auto_destroy");
  });

  test("gets, starts, stops, and destroys Fly Machines", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      // Actual Machines API acknowledgement shapes: start returns the previous state, stop and delete return ok.
      if (String(url).endsWith("/start")) return response({ previous_state: "stopped", migrated: false, new_host: "" });
      if (String(url).endsWith("/stop")) return response({ ok: true });
      if (init?.method === "DELETE") return response({ ok: true });
      return response({ id: "fly-machine-1", name: "dev", state: "started", region: "iad" });
    }) as typeof fetch;
    const capsule = new Capsule({ adapter: fly({ appName: "capsule-app", apiToken: "fly-token", fetch: fetchMock }), receipts: true });

    expect(await capsule.machine.status({ id: "fly-machine-1" })).toMatchObject({ status: "running" });
    expect(await capsule.machine.start({ id: "fly-machine-1" })).toMatchObject({
      id: "fly-machine-1",
      status: "starting",
      metadata: { previousState: "stopped" }
    });
    expect(await capsule.machine.stop({ id: "fly-machine-1", force: true })).toMatchObject({ id: "fly-machine-1", status: "stopping" });
    expect(await capsule.machine.destroy({ id: "fly-machine-1", force: true })).toMatchObject({ status: "deleted" });
    expect(calls.map((call) => [call.init.method ?? "GET", call.url])).toEqual([
      ["GET", "https://api.machines.dev/v1/apps/capsule-app/machines/fly-machine-1"],
      ["POST", "https://api.machines.dev/v1/apps/capsule-app/machines/fly-machine-1/start"],
      ["POST", "https://api.machines.dev/v1/apps/capsule-app/machines/fly-machine-1/stop"],
      ["DELETE", "https://api.machines.dev/v1/apps/capsule-app/machines/fly-machine-1?force=true"]
    ]);
  });

  test("classifies Fly API rate limits", async () => {
    const fetchMock = (async () => response({ error: "rate limited" }, 429, { "retry-after": "3" })) as typeof fetch;
    const client = new FlyClient({ apiToken: "fly-token", fetch: fetchMock });

    let thrown: unknown;
    try {
      await client.request({ path: "/v1/apps/capsule-app/machines" });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ProviderRateLimitError);
    expect(thrown).toBeInstanceOf(AdapterExecutionError);
    expect((thrown as AdapterExecutionError).cause).toMatchObject({
      providerError: { category: "rate-limit", retryable: true, status: 429, retryAfterMs: 3000 }
    });
  });
});
