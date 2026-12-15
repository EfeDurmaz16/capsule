import { readResponse } from "./credentials-response.js";

/** One provider instance per trust scope. Credentials never cross the bridge. */
export type CredentialProvider<T> = {
  get(minValidityMs?: number): Promise<T>;
  /** Forget only the rejected value. A late response must not discard a replacement. */
  invalidate?(rejectedToken: T): void;
};

type Credential<T> = { value: T; expiresAtMs: number };

export type RenewableCredentialOptions<T> = {
  load: () => Promise<Credential<T>>;
  now?: () => number;
  /** Refresh when remaining lifetime is at or below this floor. */
  minValidityMs?: number;
};

function milliseconds(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid credential timing.");
  return value;
}

export function createRenewableCredentialProvider<T>({ load, now = Date.now, minValidityMs = 0 }: RenewableCredentialOptions<T>): CredentialProvider<T> {
  const floor = milliseconds(minValidityMs);
  let cached: Credential<T> | undefined;
  let pending: Promise<Credential<T>> | undefined;

  async function renew(): Promise<Credential<T>> {
    cached = undefined;
    try {
      const { value, expiresAtMs } = await load();
      if (value == null || milliseconds(expiresAtMs) - milliseconds(now()) <= floor) throw new Error();
      cached = { value, expiresAtMs };
      return cached;
    } catch {
      // Loader errors can contain request headers, response bodies or credential paths.
      throw new Error("Credential renewal failed.");
    }
  }

  return {
    invalidate(rejectedToken) {
      if (cached?.value === rejectedToken) cached = undefined;
    },
    async get(requested = 0) {
      const minimum = Math.max(floor, milliseconds(requested));
      if (!pending && cached && cached.expiresAtMs - milliseconds(now()) > minimum) return cached.value;
      // Install the shared promise before invoking user code, even for a synchronous throw.
      pending ??= Promise.resolve()
        .then(renew)
        .finally(() => {
          pending = undefined;
        });
      const credential = await pending;
      // A caller joining a renewal may require more time than its initiator.
      if (credential.expiresAtMs - milliseconds(now()) <= minimum) throw new Error("Insufficient credential lifetime.");
      return credential.value;
    }
  };
}

export type VercelOidcOptions = {
  teamId: string;
  policyId?: string;
  /** Ask the trusted workload issuer for a current ID token on each exchange. */
  subjectToken: () => Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
  minValidityMs?: number;
};

// Public Vercel CLI application ID and grant documented at https://vercel.com/docs/cli/oidc
const vercelCliClientId = "cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp";
const vercelLifetimeSeconds = 600;

export function createVercelOidcProvider({
  teamId,
  policyId,
  subjectToken,
  fetch = globalThis.fetch,
  now = Date.now,
  minValidityMs = 30_000
}: VercelOidcOptions): CredentialProvider<string> {
  if (typeof teamId !== "string" || !/^team_[A-Za-z0-9_-]+$/.test(teamId)) throw new Error("Vercel requires a team ID.");
  if (policyId !== undefined && (typeof policyId !== "string" || !/^[A-Za-z0-9_-]+$/.test(policyId))) throw new Error("Invalid Vercel policy ID.");

  return createRenewableCredentialProvider({
    now,
    minValidityMs,
    async load() {
      const token = await subjectToken();
      // Vercel verifies the signature, issuer and policy claims. Only accept compact JWT input.
      if (typeof token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new Error();
      const body = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        client_id: vercelCliClientId,
        subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        team_id_or_slug: teamId,
        subject_token: token
      });
      if (policyId !== undefined) body.set("policy_id", policyId);
      const started = milliseconds(now());
      const response = await fetch("https://api.vercel.com/login/oauth/token", {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(30_000)
      });
      const data: unknown = JSON.parse(await readResponse(response));
      if (!data || typeof data !== "object" || !("access_token" in data) || "error" in data) throw new Error();
      if (typeof data.access_token !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(data.access_token) || data.access_token === "null") throw new Error();
      if ("token_type" in data && (typeof data.token_type !== "string" || data.token_type.toLowerCase() !== "bearer")) throw new Error();
      if ("issued_token_type" in data && data.issued_token_type !== "urn:ietf:params:oauth:token-type:access_token") throw new Error();
      // Sandbox documents ten minutes. Count network time against the lifetime and honor shorter grants.
      const seconds = "expires_in" in data ? data.expires_in : vercelLifetimeSeconds;
      if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0) throw new Error();
      return { value: data.access_token, expiresAtMs: started + Math.min(seconds, vercelLifetimeSeconds) * 1000 };
    }
  });
}
