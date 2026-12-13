import { Daytona } from "@daytona/sdk";

type Labels = Record<string, string>;
type Worker = { id: string; name: string; state: string; labels: Labels };
type Spec = { name: string; target: string; snapshot: string; labels: Labels };
const apiKey = "local-emulator-key";
const timeoutMs = 5_000;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function labels(value: unknown): value is Labels {
  return object(value) && Object.values(value).every(item => typeof item === "string");
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function worker(value: unknown, expectedId?: string): Worker {
  if (!object(value) || !identifier(value.id) || (expectedId !== undefined && value.id !== expectedId)
    || typeof value.name !== "string" || !value.name || typeof value.state !== "string" || !value.state
    || !labels(value.labels)) {
    throw new Error("Invalid Daytona worker response.");
  }
  return { id: value.id, name: value.name, state: value.state, labels: { ...value.labels } };
}

/** Exercise the pinned Daytona SDK against a local emulator. Never takes a provider credential. */
export function localDaytonaWorkerClient({ origin, target }: { origin: string; target: string }) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || new URL(origin).origin !== origin || !identifier(target)) {
    throw new Error("Daytona worker fixture requires a loopback origin and target.");
  }
  const apiUrl = origin + "/api";
  const sdk = new Daytona({ apiUrl, apiKey, target, useDeprecatedPolling: true, requestTimeoutMs: timeoutMs });

  // SDK 0.214.0 has no public transport hook. Constrain only this client's API
  // requests. Fail closed if the pinned SDK's configuration shape changes.
  const config: unknown = Reflect.get(sdk, "clientConfig");
  if (!object(config) || !object(config.baseOptions) || config.basePath !== apiUrl) {
    throw new Error("Cannot restrict Daytona SDK transport to the fixture.");
  }
  Object.assign(config.baseOptions, { maxRedirects: 0, proxy: false, adapter: "http" });

  async function resource(method: "GET" | "DELETE", id: string) {
    if (!identifier(id)) throw new Error("Invalid Daytona sandbox ID.");
    const reply = await fetch(apiUrl + "/sandbox/" + id, {
      method, headers: { authorization: "Bearer " + apiKey }, redirect: "error", signal: AbortSignal.timeout(timeoutMs)
    });
    // SDK get() may issue a second toolbox request whose 404 is not a sandbox deletion.
    if (method === "GET" && reply.status === 404) {
      const body: unknown = await reply.json();
      if (object(body) && body.message === "Sandbox not found") return null;
    }
    if (!reply.ok) throw new Error(`Daytona sandbox ${method} returned ${reply.status}.`);
    return reply;
  }

  return {
    async create(spec: Spec): Promise<Worker> {
      if (spec.target !== target) throw new Error("Daytona worker target changed.");
      const sandbox = await sdk.create({
        name: spec.name, snapshot: spec.snapshot, labels: { ...spec.labels }, public: false
      }, { timeout: timeoutMs / 1_000 });
      return worker(sandbox);
    },
    async list(match: Labels): Promise<Worker[]> {
      const result: Worker[] = [];
      for await (const sandbox of sdk.list({ labels: match, limit: 100 })) {
        result.push(worker(sandbox));
      }
      return result;
    },
    async get(id: string): Promise<Worker | null> {
      const reply = await resource("GET", id);
      return reply === null ? null : worker(await reply.json(), id);
    },
    async delete(id: string): Promise<void> {
      await resource("DELETE", id);
    }
  };
}
