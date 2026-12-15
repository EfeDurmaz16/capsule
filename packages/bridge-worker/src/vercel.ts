import { createHash } from "node:crypto";
import { posix } from "node:path";
import { Readable } from "node:stream";
import { APIError, Sandbox as VercelSandbox, type NetworkPolicy } from "@vercel/sandbox";
import {
  CaptureBudget,
  PolicyViolationError,
  ProviderValidationError,
  resolveExecOutputBounds,
  type CapsuleAdapter,
  type CapsulePolicy,
  type Sandbox
} from "@capsule-sdk/core";
import { parseVercelNetwork } from "./config.js";
import type { CredentialProvider } from "./credentials.js";
import type { BridgeDriver } from "./driver.js";
import { wallClock } from "./observe.js";
import { vercelProfile } from "./profiles.js";
import { Refusal } from "./validate.js";

export type VercelAuth = { token: string; credentialProvider?: never } | { credentialProvider: CredentialProvider<string>; token?: never };

export type VercelDriverOptions = VercelAuth & {
  binding: { account: string; project: string };
  /** Trusted transport. Receives the bearer for Sandbox or Drive API requests. */
  fetch?: typeof globalThis.fetch;
  sdk?: Pick<typeof VercelSandbox, "create" | "get">;
};

const capabilities = {
  sandbox: { networkPolicy: "native", create: "native", exec: "native", fileRead: "native", fileWrite: "native", fileList: "native", destroy: "native" }
} as const;

function firewall(policy: CapsulePolicy): "deny-all" | "allow-all" | { allow: string[] } {
  const network = parseVercelNetwork(policy.network);
  if (network.mode === "all") return "allow-all";
  return network.allowedHosts?.length ? { allow: network.allowedHosts } : "deny-all";
}

function verifyFirewall(policy: CapsulePolicy, observed: NetworkPolicy | undefined): void {
  const expected = firewall(policy);
  if (observed === expected) return;
  if (typeof expected === "object" && typeof observed === "object" && Array.isArray(observed.allow) && !observed.subnets?.allow?.length) {
    const actual = [...new Set(observed.allow)].sort();
    if (actual.length === expected.allow.length && actual.every((host, index) => host === expected.allow[index])) return;
  }
  throw new PolicyViolationError("Vercel session egress policy is missing or differs from worker policy");
}

function nameFor(key: string): string {
  return "fabric-" + createHash("sha256").update(key).digest("hex").slice(0, 40);
}

export function isVercelSandboxMissing(error: unknown): boolean {
  return error instanceof APIError && error.response.status === 404;
}

export interface VercelConnection {
  teamId: string;
  projectId: string;
  token: string;
  fetch: typeof globalThis.fetch;
}

function scopeError() {
  return new DOMException("Vercel worker transport scope changed.", "AbortError");
}

// JWT hints can only narrow authority. Vercel verifies the bearer on every request.
function assertTokenScope(token: string, teamId: string, projectId: string) {
  const parts = token.split(".");
  if (parts.length !== 3) return;
  let claims: { owner_id?: unknown; project_id?: unknown };
  try {
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return; // Opaque access token.
  }
  if ((claims?.owner_id !== undefined && claims.owner_id !== teamId) || (claims?.project_id !== undefined && claims.project_id !== projectId)) {
    throw scopeError();
  }
}

/**
 * Call the returned function immediately before SDK create/get and pass the
 * entire result, including fetch. A failed preflight leaves a create unclaimed.
 * Each later request through that SDK handle checks the provider again.
 */
export function vercelConnector(options: VercelDriverOptions) {
  const { account: teamId, project: projectId } = options.binding;
  const { credentialProvider, token, fetch: transport = globalThis.fetch } = options;
  const valid = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._~+/-]+=*$/.test(value);
  if (
    !teamId?.trim() ||
    !projectId?.trim() ||
    (credentialProvider === undefined ? !valid(token) : token !== undefined || typeof credentialProvider?.get !== "function")
  ) {
    throw new Error("Vercel requires an explicit team, project and exactly one credential source.");
  }
  async function resolveToken() {
    let value: unknown;
    try {
      value = credentialProvider ? await credentialProvider.get() : token;
    } catch {
      // AbortError also prevents SDK retries with a stale token.
      throw new DOMException("Vercel credential unavailable.", "AbortError");
    }
    if (!valid(value)) throw new DOMException("Vercel credential unavailable.", "AbortError");
    assertTokenScope(value, teamId, projectId);
    return value;
  }
  return async (): Promise<VercelConnection> => {
    let first: string | undefined = await resolveToken();
    const scopedFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      // Session operations use the ID returned by a project-scoped create or get.
      const session = url.pathname.startsWith("/v2/sandboxes/sessions/");
      const create = init?.method === "POST" && (url.pathname === "/v3/sandboxes" || /^\/v1\/drives\/[^/]+$/.test(url.pathname));
      const requestProject = create
        ? typeof init.body === "string" && (JSON.parse(init.body) as { projectId?: unknown }).projectId
        : url.searchParams.get("projectId");
      if (
        url.origin !== "https://api.vercel.com" ||
        !/^\/(?:v[23]\/sandboxes|v1\/drives)(?:\/|$)/.test(url.pathname) ||
        url.searchParams.getAll("teamId").length !== 1 ||
        url.searchParams.get("teamId") !== teamId ||
        url.searchParams.getAll("projectId").some((id) => id !== projectId) ||
        (requestProject !== projectId && !(session && requestProject === null))
      )
        throw scopeError();
      const bearer = first ?? (await resolveToken());
      first = undefined;
      init?.signal?.throwIfAborted();
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${bearer}`);
      // SDK 4.1 retries detached starts on transport errors, 429 and 5xx. A
      // command may already be running, so abort retries before returning control.
      const startsCommand = init?.method === "POST" && /^\/v2\/sandboxes\/sessions\/[^/]+\/cmd$/.test(url.pathname);
      let response: Response;
      try {
        response = await transport(input, { ...init, headers, credentials: "omit", redirect: "error" });
      } catch (error) {
        if (startsCommand) throw new DOMException("Vercel command start outcome unknown.", "AbortError");
        if (!credentialProvider) throw error;
        throw new DOMException("Vercel request failed. Verify the operation by observation.", "AbortError");
      }
      if (startsCommand && (response.status === 429 || response.status >= 500)) {
        void response.body?.cancel().catch(() => {});
        throw new DOMException("Vercel command start outcome unknown.", "AbortError");
      }
      // APIError retains raw response bodies. Do not propagate echoed credentials.
      if (!response.ok && credentialProvider) {
        void response.body?.cancel().catch(() => {});
        // Vercel can return 403 on expiry. Refresh only on a later operation.
        if (response.status === 401 || response.status === 403) {
          try {
            credentialProvider.invalidate?.(bearer);
          } catch {
            // Preserve the original refusal even if a custom provider fails.
          }
        }
        const retry = response.headers.get("retry-after");
        const validRetry = retry && (/^\d+$/.test(retry) || new Date(retry).toUTCString() === retry);
        return new Response(null, { status: response.status, headers: validRetry ? { "retry-after": retry } : {} });
      }
      return response;
    };
    // SDK 4.1 auto-refreshes explicit JWTs from ambient OIDC. Only the scoped
    // transport may choose a bearer, even on an already attached session.
    return { teamId, projectId, token: credentialProvider || first.includes(".") ? "capsule-scoped" : first, fetch: scopedFetch };
  };
}

export async function getVercelSandbox(
  sdk: Pick<typeof VercelSandbox, "get">,
  credentials: VercelConnection,
  name: string
): Promise<VercelSandbox | undefined> {
  try {
    return await sdk.get({ ...credentials, name, resume: false });
  } catch (error) {
    if (isVercelSandboxMissing(error)) return undefined;
    throw error;
  }
}

export function vercelDriver(options: VercelDriverOptions): BridgeDriver {
  const sdk = options.sdk ?? VercelSandbox;
  const binding = { ...options.binding };
  const connect = vercelConnector(options);
  const get = async (name: string) => getVercelSandbox(sdk, await connect(), name);

  const adapter: BridgeDriver["adapter"] = (hooks): CapsuleAdapter => {
    const wrap = (sandbox: VercelSandbox, policy: CapsulePolicy): Sandbox => ({
      handle: { id: sandbox.name, provider: "vercel", createdAt: sandbox.createdAt.toISOString() },
      async exec(spec) {
        if (sandbox.status !== "running") throw new ProviderValidationError("sandbox is not running", { category: "validation", retryable: false });
        if (typeof spec.command === "string" || !spec.command[0]) {
          throw new ProviderValidationError("Vercel exec requires argv", { category: "validation", retryable: false });
        }
        const [cmd, ...args] = spec.command;
        const bounds = resolveExecOutputBounds({ deadlineMs: (spec.timeoutMs ?? 60_000) + 10_000, ...spec.bounds }, policy);
        const budgets = { stdout: new CaptureBudget(bounds.stdout), stderr: new CaptureBudget(bounds.stderr) };
        const output = { stdout: "", stderr: "" };
        // Pin to the observed session: sandbox.runCommand can resume onto a different session.
        const session = sandbox.currentSession();
        verifyFirewall(policy, session.networkPolicy);
        const command = await session.runCommand({
          cmd,
          args,
          detached: true,
          ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
          ...(spec.env === undefined ? {} : { env: spec.env }),
          ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
          ...(spec.input === undefined ? {} : { stdin: Readable.from([spec.input]) })
        });
        hooks.onRunning("running");
        const capture = async () => {
          const signal = AbortSignal.timeout(Math.max(bounds.stdout.deadlineMs, bounds.stderr.deadlineMs));
          for await (const { stream, data } of command.logs({ signal })) {
            if (stream === "stdout" || stream === "stderr") output[stream] += budgets[stream].takeText(data);
          }
        };
        const [completed] = await Promise.all([command.wait(), capture()]);
        return {
          exitCode: completed.exitCode,
          ...output,
          logs: [],
          artifacts: [],
          truncation: { stdout: budgets.stdout.truncation(), stderr: budgets.stderr.truncation() }
        };
      },
      async writeFile(path, content) {
        await sandbox.writeFiles([{ path, content }]);
      },
      async readFile(path) {
        const data = await sandbox.readFileToBuffer({ path });
        if (data === null) throw new ProviderValidationError("file does not exist", { category: "validation", retryable: false });
        return data;
      },
      async listFiles(path) {
        const entries = await sandbox.fs.readdir(path, { withFileTypes: true });
        return entries.map((entry) => ({
          name: entry.name,
          path: posix.join(path, entry.name),
          type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "unknown"
        }));
      },
      async destroy() {
        try {
          await sandbox.delete({ deleteOrphanSnapshots: true });
        } catch (error) {
          if (!isVercelSandboxMissing(error)) throw error;
        }
      }
    });

    return {
      name: "vercel-sandbox",
      provider: "vercel",
      capabilities,
      sandbox: {
        async create(spec, context) {
          const sandbox = await sdk.create({
            ...(await connect()),
            name: nameFor(hooks.operation.key),
            persistent: false,
            networkPolicy: firewall(context.policy),
            timeout: 300_000,
            resources: { vcpus: 1 },
            ...(spec.image === undefined ? {} : { image: spec.image }),
            ...(spec.env === undefined ? {} : { env: spec.env }),
            ...(spec.labels === undefined ? {} : { tags: spec.labels })
          });
          return wrap(sandbox, context.policy);
        },
        async attach(spec, context) {
          const sandbox = await get(spec.id);
          if (!sandbox) throw new ProviderValidationError("sandbox does not exist", { category: "validation", retryable: false });
          return wrap(sandbox, context.policy);
        }
      }
    };
  };

  return {
    profile: vercelProfile,
    clock: wallClock,
    binding: async () => ({ ...binding }),
    adapter,
    admit(request) {
      if (request.action === "sandbox.create" && Object.keys(request.params.labels).length > 0) {
        return new Refusal("provider_failed", "provider_refused", "Vercel bridge reserves sandbox tags for Fabric ownership");
      }
      return undefined;
    },
    async read(nativeId) {
      const sandbox = await get(nativeId);
      if (!sandbox) return { exists: false };
      const job = sandbox.tags?.["fabric.job"];
      const operation = sandbox.tags?.["fabric.operation"];
      return {
        exists: true,
        status: sandbox.status,
        owner: { ...(job ? { job } : {}), ...(operation ? { operation } : {}) }
      };
    },
    async findCreated(operationId, key) {
      const sandbox = await get(nameFor(key));
      if (!sandbox) return undefined;
      if (sandbox.tags?.["fabric.operation"] !== operationId) throw new Error("Vercel sandbox name collision");
      return sandbox.name;
    },
    terminal(action, state) {
      if (action === "sandbox.destroy" && !state.exists) return { terminal: true };
      if (action !== "sandbox.destroy" && state.status === "running") return { terminal: true };
      return { terminal: false, state: state.status ?? "absent" };
    },
    resourceName: (_operationId, key) => nameFor(key),
    secret: () => undefined,
    now: () => new Date()
  };
}
