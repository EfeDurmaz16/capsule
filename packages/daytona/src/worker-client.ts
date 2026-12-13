import { Daytona } from "@daytona/sdk";

type Labels = Record<string, string>;
type Worker = {
  id: string;
  name: string;
  state: string;
  labels: Labels;
  target?: string;
  snapshot?: string;
  public?: boolean;
  networkBlockAll?: boolean;
  autoDestroyAt?: string;
  autoDeleteInterval?: number;
  autoStopInterval?: number;
};
type Spec = { name: string; target: string; snapshot: string; labels: Labels };

export interface DaytonaWorkerClientOptions {
  apiKey: string;
  target: string;
  /** Hard lifetime from creation, including idle time. Must be greater than zero. */
  ttlMinutes: number;
  /** Stop after this many idle minutes. Ephemeral workers are deleted on stop. */
  autoStopInterval: number;
  /** Require a provider-confirmed outbound block before opening a worker session. */
  networkBlockAll?: true;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function labels(value: unknown): value is Labels {
  return object(value) && Object.values(value).every((item) => typeof item === "string");
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function worker(value: unknown, expectedId?: string): Worker {
  if (
    !object(value) ||
    !identifier(value.id) ||
    (expectedId !== undefined && value.id !== expectedId) ||
    typeof value.name !== "string" ||
    !value.name ||
    typeof value.state !== "string" ||
    !value.state ||
    !labels(value.labels)
  ) {
    throw new Error("Invalid Daytona worker response.");
  }
  return {
    id: value.id,
    name: value.name,
    state: value.state,
    labels: { ...value.labels },
    target: typeof value.target === "string" ? value.target : undefined,
    snapshot: typeof value.snapshot === "string" ? value.snapshot : undefined,
    public: typeof value.public === "boolean" ? value.public : undefined,
    // Do not infer enforcement from a create echo, list result or request parameter.
    ...(expectedId && typeof value.networkBlockAll === "boolean" && { networkBlockAll: value.networkBlockAll }),
    autoDestroyAt: typeof value.autoDestroyAt === "string" ? value.autoDestroyAt : undefined,
    autoDeleteInterval: typeof value.autoDeleteInterval === "number" ? value.autoDeleteInterval : undefined,
    autoStopInterval: typeof value.autoStopInterval === "number" ? value.autoStopInterval : undefined
  };
}

/** Exercise the pinned Daytona SDK against a local emulator. Never takes a provider credential. */
export function localDaytonaWorkerClient({ origin, target }: { origin: string; target: string }) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || new URL(origin).origin !== origin || !identifier(target)) {
    throw new Error("Daytona worker fixture requires a loopback origin and target.");
  }
  const { sandbox: _sandbox, ...fixture } = client(origin + "/api", "local-emulator-key", target);
  return fixture;
}

/** Private ephemeral workers for a trusted lease authority. Keep the provider key off the guest. */
export function daytonaWorkerClient({ apiKey, target, ttlMinutes, autoStopInterval, networkBlockAll }: DaytonaWorkerClientOptions) {
  if (
    !apiKey?.trim() ||
    /\s/.test(apiKey) ||
    !identifier(target) ||
    !Number.isSafeInteger(ttlMinutes) ||
    ttlMinutes < 1 ||
    !Number.isSafeInteger(autoStopInterval) ||
    autoStopInterval < 1 ||
    autoStopInterval > ttlMinutes
  ) {
    throw new Error("Expected a Daytona key, target and positive time limits with idle stop no later than expiry.");
  }
  if (networkBlockAll !== undefined && networkBlockAll !== true) {
    throw new Error("Set networkBlockAll to true or omit it.");
  }
  return client("https://app.daytona.io/api", apiKey, target, {
    ttlMinutes,
    autoStopInterval,
    ...(networkBlockAll && { networkBlockAll })
  });
}

function client(
  apiUrl: string,
  apiKey: string,
  target: string,
  settings?: Pick<DaytonaWorkerClientOptions, "ttlMinutes" | "autoStopInterval" | "networkBlockAll">
) {
  const timeoutMs = settings ? 15_000 : 5_000;
  const sdk = new Daytona({ apiUrl, apiKey, target, useDeprecatedPolling: true, requestTimeoutMs: timeoutMs });

  // SDK 0.214.0 has no public transport hook. Constrain only this client's API
  // requests. Fail closed if the pinned SDK's configuration shape changes.
  const config: unknown = Reflect.get(sdk, "clientConfig");
  if (!object(config) || !object(config.baseOptions) || config.basePath !== apiUrl) {
    throw new Error("Cannot restrict Daytona SDK transport to the selected origin.");
  }
  Object.assign(config.baseOptions, { maxRedirects: 0, proxy: false, adapter: "http" });

  async function resource(method: "GET" | "DELETE", id: string, signal = AbortSignal.timeout(timeoutMs)) {
    if (!identifier(id)) throw new Error("Invalid Daytona sandbox ID.");
    const reply = await fetch(apiUrl + "/sandbox/" + id, {
      method,
      headers: { authorization: "Bearer " + apiKey },
      redirect: "error",
      signal
    });
    // SDK get() may issue a second toolbox request whose 404 is not a sandbox deletion.
    if (method === "GET" && reply.status === 404) {
      const body: unknown = await reply.json();
      if (object(body) && (body.message === "Sandbox not found" || body.message === `Sandbox with ID or name ${id} not found`)) return null;
    }
    if (!reply.ok) throw new Error(`Daytona sandbox ${method} returned ${reply.status}.`);
    return reply;
  }

  async function get(id: string): Promise<Worker | null> {
    const reply = await resource("GET", id);
    return reply === null ? null : worker(await reply.json(), id);
  }

  return {
    async create(spec: Spec): Promise<Worker> {
      if (spec.target !== target) throw new Error("Daytona worker target changed.");
      if (!spec.name?.trim() || !spec.snapshot?.trim() || !labels(spec.labels)) throw new Error("Invalid Daytona worker request.");
      const sandbox = await sdk.create(
        {
          name: spec.name,
          snapshot: spec.snapshot,
          labels: { ...spec.labels },
          public: false,
          ...(settings && { ...settings, ephemeral: true })
        },
        { timeout: settings ? 65 : 5 }
      );
      return worker(sandbox);
    },
    async list(match: Labels): Promise<Worker[]> {
      const result: Worker[] = [];
      for await (const sandbox of sdk.list({ labels: match, limit: 100 })) {
        result.push(worker(sandbox));
      }
      return result;
    },
    get,
    async delete(id: string): Promise<void> {
      await resource("DELETE", id);
      if (!settings) return;
      // Acknowledged deletes can briefly leave a renamed, unlabelled tombstone.
      // Never adopt that object or send another mutation. Only wait for exact-ID absence.
      const deadline = AbortSignal.timeout(timeoutMs);
      for (let attempt = 0; attempt < 20; attempt++) {
        const reply = await resource("GET", id, deadline);
        if (reply === null) return;
        const record: unknown = await reply.json();
        if (!object(record) || record.id !== id) throw new Error("Daytona deletion identity changed.");
        await new Promise((resolve) => setTimeout(resolve, Math.min(100 * (attempt + 1), 800)));
      }
      throw new Error("Daytona sandbox removal not confirmed.");
    },
    async sandbox(id: string, expectedSnapshot?: string) {
      if (!identifier(id)) throw new Error("Invalid Daytona sandbox ID.");
      // Keep ownership reads available for cleanup even if policy cannot be confirmed.
      if (settings?.networkBlockAll && (await get(id))?.networkBlockAll !== true) {
        throw new Error("Daytona did not confirm the worker network block.");
      }
      const handle = await sdk.get(id);
      if (settings?.networkBlockAll && handle.networkBlockAll !== true) {
        throw new Error("Daytona SDK handle did not confirm the worker network block.");
      }
      if (
        handle.id !== id ||
        handle.public !== false ||
        handle.target !== target ||
        handle.state !== "started" ||
        (expectedSnapshot !== undefined && handle.snapshot !== expectedSnapshot)
      ) {
        throw new Error("Daytona worker is unavailable or outside the requested scope.");
      }
      return handle;
    }
  };
}
