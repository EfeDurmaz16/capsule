import { readResponse } from "./credentials-response.js";
import { createRenewableCredentialProvider, type CredentialProvider } from "./credentials.js";

export interface AwsWebIdentityCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken: string;
}

interface Source {
  /** Trusted worker-side source of short-lived, audience-specific OIDC assertions. */
  assertion: CredentialProvider<string>;
}

export interface AwsWebIdentityOptions extends Source {
  region: string;
  roleArn: string;
  roleSessionName: string;
  durationSeconds?: number;
}

export interface GcpWorkloadIdentityOptions extends Source {
  audience: string;
  scopes: readonly string[];
}

export interface AzureFederatedIdentityOptions extends Source {
  tenantId: string;
  clientId: string;
  scope: string;
}

const accessTokenType = "urn:ietf:params:oauth:token-type:access_token";
const guid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function exchange<T>(
  assertion: CredentialProvider<string>,
  endpoint: string,
  fields: Record<string, string>,
  assertionField: string,
  parse: (body: string, started: number) => { value: T; expiresAtMs: number }
): CredentialProvider<T> {
  return createRenewableCredentialProvider({
    minValidityMs: 30_000,
    async load() {
      const jwt = await assertion.get(15_000);
      if (!matches(jwt, /^[\w-]+\.[\w-]+\.[\w-]+$/)) throw new Error("Invalid OIDC assertion.");
      // Count a relative lifetime from before the request, including transit time.
      const started = Date.now();
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(10_000),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...fields, [assertionField]: jwt })
      });
      return parse(await readResponse(response), started);
    }
  });
}

function bearer(body: string, started: number, google: boolean) {
  const data: unknown = JSON.parse(body);
  if (
    !data ||
    typeof data !== "object" ||
    "error" in data ||
    !("token_type" in data) ||
    !matches(data.token_type, /^Bearer$/i) ||
    !("access_token" in data) ||
    data.access_token === "null" ||
    !matches(data.access_token, /^[A-Za-z0-9._~+/-]+=*$/) ||
    !("expires_in" in data) ||
    typeof data.expires_in !== "number" ||
    !Number.isSafeInteger(data.expires_in) ||
    data.expires_in <= 0 ||
    data.expires_in > 86_400 ||
    (google && (!("issued_token_type" in data) || data.issued_token_type !== accessTokenType))
  )
    throw new Error("Invalid bearer token response.");
  return { value: data.access_token, expiresAtMs: started + data.expires_in * 1000 };
}

// Read only the scalar STS Query response subset. Never resolve XML entities.
function awsCredentials(xml: string, started: number, durationSeconds: number) {
  const invalid = new Error("Invalid STS credentials.");
  const envelope = xml.trim().replace(/^<\?xml [^>]+>\s*/, "");
  const root = /^<AssumeRoleWithWebIdentityResponse(?: xmlns="https:\/\/sts\.amazonaws\.com\/doc\/2011-06-15\/")?>\s*<AssumeRoleWithWebIdentityResult>/;
  if (envelope.includes("<!") || !root.test(envelope) || !envelope.endsWith("</AssumeRoleWithWebIdentityResponse>")) throw invalid;
  const result = envelope.split("</AssumeRoleWithWebIdentityResult>");
  if (result.length !== 2) throw invalid;
  const credentials = result[0].split(/<\/?Credentials>/);
  if (credentials.length !== 3 || !result[0].includes(`<Credentials>${credentials[1]}</Credentials>`)) throw invalid;
  const fields = new Map<string, string>();
  const residue = credentials[1].replace(/<(AccessKeyId|SecretAccessKey|SessionToken|Expiration)>([^<>&\s]+)<\/\1>/g, (_, field: string, value: string) => {
    if (fields.has(field)) throw invalid;
    fields.set(field, value);
    return "";
  });
  const accessKeyId = fields.get("AccessKeyId");
  const secretAccessKey = fields.get("SecretAccessKey");
  const sessionToken = fields.get("SessionToken");
  const expiration = fields.get("Expiration");
  if (
    residue.trim() ||
    !matches(accessKeyId, /^[A-Z0-9]{16,128}$/) ||
    !matches(secretAccessKey, /^[A-Za-z0-9/+=]+$/) ||
    !matches(sessionToken, /^[A-Za-z0-9/+=._-]+$/) ||
    !expiration ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(expiration)
  )
    throw invalid;
  const expiresAtMs = Date.parse(expiration);
  if (!Number.isFinite(expiresAtMs) || !new Date(expiresAtMs).toISOString().startsWith(expiration.slice(0, 19))) throw invalid;
  return { value: Object.freeze({ accessKeyId, secretAccessKey, sessionToken }), expiresAtMs: Math.min(expiresAtMs, started + durationSeconds * 1000) };
}

export function createAwsWebIdentityProvider({
  assertion,
  region,
  roleArn,
  roleSessionName,
  durationSeconds = 900
}: AwsWebIdentityOptions): CredentialProvider<AwsWebIdentityCredentials> {
  if (
    !matches(region, /^(?:us|eu|ap|sa|ca|me|af|il|mx)-[a-z]+-\d$/) ||
    !matches(roleArn, /^arn:aws:iam::\d{12}:role\/(?:[\w+=,.@-]+\/)*[\w+=,.@-]{1,64}$/) ||
    !matches(roleSessionName, /^[\w+=,.@-]{2,64}$/) ||
    !Number.isInteger(durationSeconds) ||
    durationSeconds < 900 ||
    durationSeconds > 43200
  )
    throw new Error("Invalid AWS federation configuration.");
  return exchange(
    assertion,
    `https://sts.${region}.amazonaws.com/`,
    {
      Version: "2011-06-15",
      Action: "AssumeRoleWithWebIdentity",
      RoleArn: roleArn,
      RoleSessionName: roleSessionName,
      DurationSeconds: String(durationSeconds)
    },
    "WebIdentityToken",
    (xml, started) => awsCredentials(xml, started, durationSeconds)
  );
}

export function createGcpWorkloadIdentityProvider({ assertion, audience, scopes }: GcpWorkloadIdentityOptions): CredentialProvider<string> {
  if (
    !matches(audience, /^\/\/iam\.googleapis\.com\/projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{4,32}\/providers\/[a-z0-9-]{4,32}$/) ||
    !Array.isArray(scopes) ||
    scopes.length === 0 ||
    !scopes.every((scope) => matches(scope, /^https:\/\/www\.googleapis\.com\/auth\/[\w.-]+$/))
  )
    throw new Error("Invalid Google federation configuration.");
  return exchange(
    assertion,
    "https://sts.googleapis.com/v1/token",
    {
      audience,
      scope: scopes.join(" "),
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      requested_token_type: accessTokenType,
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt"
    },
    "subject_token",
    (body, started) => bearer(body, started, true)
  );
}

export function createAzureFederatedIdentityProvider({ assertion, tenantId, clientId, scope }: AzureFederatedIdentityOptions): CredentialProvider<string> {
  if (!matches(tenantId, guid) || !matches(clientId, guid) || !matches(scope, /^(?:https|api):\/\/[\w.-]+(?:\/[\w.-]*)*\/\.default$/)) {
    throw new Error("Invalid Azure federation configuration.");
  }
  return exchange(
    assertion,
    `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
    {
      client_id: clientId,
      grant_type: "client_credentials",
      scope,
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"
    },
    "client_assertion",
    (body, started) => bearer(body, started, false)
  );
}
