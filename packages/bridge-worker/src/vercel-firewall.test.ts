import { Sandbox } from "@vercel/sandbox";
import { describe, expect, it, vi } from "vitest";
import { ConfigError, parseWorkerConfig } from "./config.js";
import { readFixture, TestConnection } from "./harness.test.support.js";
import { dockerProfile, vercelProfile } from "./profiles.js";
import { vercelDriver } from "./vercel.js";

const binding = { account: "team_example", project: "prj_example" };
const message = (name: string) => readFixture<{ message: Record<string, unknown> }>(`cases/${name}_valid.json`).message;

async function connect(policy: object, observed: unknown) {
  const config = parseWorkerConfig(
    {
      binding,
      policy,
      approvals: [{ ref: "apr-destroy-1", action: "sandbox.destroy", native_id: null }]
    },
    vercelProfile
  );
  const commands = vi.fn().mockResolvedValue({
    logs: async function* () {
      yield { stream: "stdout", data: "ok" };
    },
    wait: async () => ({ exitCode: 0 })
  });
  const creates: unknown[] = [];
  let existing: Record<string, unknown> | undefined;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.method === "POST") {
      expect(new URL(request.url).pathname).toBe("/v3/sandboxes");
      const body = (await request.json()) as Record<string, unknown>;
      creates.push(body.networkPolicy);
      existing = { name: body.name, tags: body.tags, persistent: false, createdAt: 1, updatedAt: 1, currentSessionId: "session", status: "running" };
    }
    if (!existing) return Response.json({ error: { code: "not_found" } }, { status: 404 });
    if (request.method === "DELETE") {
      const sandbox = existing;
      existing = undefined;
      return Response.json({ sandbox });
    }
    return Response.json({
      sandbox: { ...existing, networkPolicy: { mode: "deny-all" } },
      session: {
        id: "session",
        memory: 2048,
        vcpus: 1,
        region: "iad1",
        timeout: 300000,
        status: "running",
        requestedAt: 1,
        createdAt: 1,
        cwd: "/vercel/sandbox",
        updatedAt: 1,
        networkPolicy: observed
      },
      routes: []
    });
  };
  const driver = vercelDriver({
    binding,
    token: "fixture-token",
    sdk: {
      create: (params) => Sandbox.create({ ...params, fetch }),
      get: async (params) => {
        const sandbox = await Sandbox.get({ ...params, fetch });
        sandbox.runCommand = vi.fn().mockRejectedValue(new Error("must dispatch to the verified session without auto-resume"));
        sandbox.currentSession().runCommand = commands;
        return sandbox;
      }
    }
  });
  const connection = new TestConnection(driver, config);
  connection.send({ ...message("hello"), profile: "vercel" });
  expect(await connection.next()).toMatchObject({ type: "hello_ack" });
  connection.send(message("request_create"));
  const created = await connection.next();
  expect(created).toMatchObject({ type: "result", state: "completed" });
  const target = created.resource;
  connection.send({ ...message("request_exec"), target });
  let answer = await connection.next();
  while (answer.type === "progress") answer = await connection.next();
  return { connection, target, answer, commands, creates };
}

describe("Vercel bridge egress with the pinned SDK and a local transport", () => {
  it.each([
    [{}, { mode: "deny-all" }, { mode: "deny-all" }],
    [{ network: { mode: "allowlist", allowedHosts: [] } }, { mode: "deny-all" }, { mode: "deny-all" }],
    [{ network: { mode: "all" } }, { mode: "allow-all" }, { mode: "allow-all" }],
    [
      { network: { mode: "allowlist", allowedHosts: ["b.example.com", "A.example.com", "a.example.com"] } },
      { mode: "custom", allowedDomains: ["b.example.com", "a.example.com"] },
      { allow: ["a.example.com", "b.example.com"] }
    ]
  ] as const)("sends the firewall at create and permits the exact session %j", async (policy, observed, sent) => {
    const { creates, answer, commands } = await connect(policy, observed);
    expect(creates).toEqual([sent]);
    expect(answer).toMatchObject({ type: "result", state: "completed" });
    expect(commands).toHaveBeenCalledOnce();
  });

  it("refuses an older unrestricted session even when the sandbox metadata reports deny-all", async () => {
    const { commands, answer } = await connect({}, { mode: "allow-all" });
    expect(commands).not.toHaveBeenCalled();
    expect(answer).toMatchObject({ type: "error", error: { code: "denied", reason: "policy_denied", effect: "none" } });
  });

  it.each([
    [undefined],
    [{ mode: "allow-all" }],
    [{ mode: "custom", allowedDomains: ["a.example.com", "b.example.com"] }],
    [{ mode: "custom", allowedDomains: ["a.example.com"], allowedCIDRs: ["0.0.0.0/0"] }]
  ])("blocks a missing or changed session policy and preserves cleanup %j", async (observed) => {
    const { connection, target, answer, commands } = await connect({ network: { mode: "allowlist", allowedHosts: ["a.example.com"] } }, observed);
    expect(commands).not.toHaveBeenCalled();
    expect(answer).toMatchObject({ type: "error", error: { code: "denied", reason: "policy_denied", effect: "none" } });
    connection.send({ ...message("request_destroy"), target });
    expect(await connection.next()).toMatchObject({ type: "result", state: "completed" });
  });

  it("rejects unsupported host syntax, unexpected fields and profiles before provisioning", () => {
    for (const network of [
      null,
      { mode: "other" },
      { mode: "none", allowedHosts: [] },
      { mode: "all", allowHosts: [] },
      { mode: "allowlist" },
      ...["*", "*.example.com", "example.com:443", "127.0.0.1", "10.0.0.0/8", "https://example.com", "a..example.com", "a.example.com\n"].map((host) => ({
        mode: "allowlist",
        allowedHosts: [host]
      }))
    ])
      expect(() => parseWorkerConfig({ policy: { network } }, vercelProfile)).toThrow(ConfigError);
    expect(() => parseWorkerConfig({ policy: { network: { mode: "none" } } }, dockerProfile)).toThrow(ConfigError);
  });
});
