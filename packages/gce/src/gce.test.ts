import { Capsule } from "@capsule-sdk/core";
import { expect, it, vi } from "vitest";
import { gce } from "./index.js";

it("reuses the GCE request ID for a retried machine create and sets runner protections", async () => {
  const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ name: "operation-1", status: "PENDING" }));
  const capsule = new Capsule({
    adapter: gce({
      projectId: "example-project",
      zone: "europe-west3-c",
      accessToken: () => "fixture-token",
      fetch: fetcher,
      maxRunSeconds: 7200,
      startupScript: "#!/bin/sh\ntrue"
    })
  });
  const spec = { name: "fabric-smoke", idempotencyKey: "smoke-1" };
  await capsule.machine.create(spec);
  await capsule.machine.create(spec);
  const [url, init] = fetcher.mock.calls[0]!;
  expect(fetcher.mock.calls[1]![0]).toBe(url);
  expect(new URL(String(url)).searchParams.get("requestId")).toMatch(/^[\da-f-]{36}$/);
  const body = JSON.parse(String(init?.body));
  expect(body.disks[0].autoDelete).toBe(true);
  expect(body.networkInterfaces).toEqual([{ network: "global/networks/default", accessConfigs: [{ type: "ONE_TO_ONE_NAT", name: "External NAT" }] }]);
  expect(body.serviceAccounts).toEqual([]);
  expect(body.scheduling).toEqual({ maxRunDuration: { seconds: "7200" }, instanceTerminationAction: "DELETE" });
  expect(body.metadata.items).toContainEqual({ key: "block-project-ssh-keys", value: "TRUE" });
});

it("requests private IPv4 and verifies the provider's network interfaces on status", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ name: "operation-private", status: "PENDING" }))
    .mockResolvedValueOnce(Response.json({ status: "RUNNING", networkInterfaces: [{ stackType: "IPV4_ONLY", networkIP: "10.0.0.42" }] }));
  const capsule = new Capsule({
    adapter: gce({
      projectId: "example-project",
      zone: "europe-west3-c",
      network: "runner-vpc",
      externalIp: false,
      accessToken: () => "fixture-token",
      fetch: fetcher
    })
  });
  await expect(capsule.machine.create({ name: "private-runner" })).resolves.toMatchObject({ status: "creating" });
  expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body)).networkInterfaces).toEqual([{ network: "global/networks/runner-vpc", stackType: "IPV4_ONLY" }]);
  await expect(capsule.machine.status({ id: "private-runner" })).resolves.toMatchObject({
    status: "running",
    metadata: { privateIp: "10.0.0.42", externalIpVerifiedAbsent: true }
  });
  expect(String(fetcher.mock.calls[1]![0])).toMatch(/\/instances\/private-runner$/);
});

it.each([
  { status: "RUNNING" },
  { status: "RUNNING", networkInterfaces: [] },
  { status: "RUNNING", networkInterfaces: [{ networkIP: "10.0.0.42" }, { accessConfigs: [{}] }] },
  { status: "RUNNING", networkInterfaces: [{ ipv6AccessConfigs: [{}] }] },
  { status: "RUNNING", networkInterfaces: [{ stackType: "IPV4_IPV6" }] }
])("rejects a status that cannot verify private IPv4: %j", async (instance) => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(instance));
  const capsule = new Capsule({
    adapter: gce({ projectId: "example-project", zone: "europe-west3-c", externalIp: false, accessToken: () => "fixture-token", fetch: fetcher })
  });
  await expect(capsule.machine.status({ id: "private-runner" })).rejects.toThrow(/private IP verification|non-private IPv4/);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("uses a separate stable request ID for private-only creation", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ name: "operation", status: "PENDING" }));
  const options = { projectId: "example-project", zone: "europe-west3-c", accessToken: () => "fixture-token", fetch: fetcher };
  const publicCapsule = new Capsule({ adapter: gce(options) });
  const privateCapsule = new Capsule({ adapter: gce({ ...options, externalIp: false }) });
  const spec = { name: "runner", idempotencyKey: "one-request" };
  await publicCapsule.machine.create(spec);
  await privateCapsule.machine.create(spec);
  await privateCapsule.machine.create(spec);
  expect(fetcher.mock.calls[1]![0]).toEqual(fetcher.mock.calls[2]![0]);
  expect(fetcher.mock.calls[1]![0]).not.toEqual(fetcher.mock.calls[0]![0]);
});

it("rejects invalid externalIp values before requesting access", () => {
  const accessToken = vi.fn(() => "fixture-token");
  expect(() => gce({ projectId: "example-project", zone: "europe-west3-c", externalIp: "false" as unknown as boolean, accessToken })).toThrow(
    /externalIp must be a boolean/
  );
  expect(accessToken).not.toHaveBeenCalled();
});

it("distinguishes a pending deletion from a confirmed absence", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ name: "operation-2", status: "RUNNING" }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  const capsule = new Capsule({
    adapter: gce({ projectId: "example-project", zone: "europe-west3-c", accessToken: () => "fixture-token", fetch: fetcher })
  });
  await expect(capsule.machine.destroy({ id: "fabric-smoke" })).resolves.toMatchObject({ status: "destroying" });
  await expect(capsule.machine.status({ id: "fabric-smoke" })).resolves.toMatchObject({ status: "deleted" });
});
