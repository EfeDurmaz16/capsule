# Worker credentials

Use a separate provider for each issuer, team, project and policy. Construct it on the worker host. Keep subject tokens, provider credentials and issuer configuration out of bridge messages, sandbox environments, receipts and logs.

## Vercel from external CI

1. Set up a [Vercel CLI OIDC policy](https://vercel.com/docs/cli/oidc) for the intended project. Match the issuer, audience and workload identity, including the trusted repository and branch where applicable. Grant `sandbox run` for [Sandbox read and write access](https://vercel.com/docs/sandbox/concepts/authentication).
2. Set `binding.account` to the team ID (`team_...`) and `binding.project` to the project ID (`prj_...`) in the [worker configuration](bridge-protocol.md). Vercel checks the signature and policy claims. The exchange selects a team. Project authorization comes from the policy and the driver sends the explicit project ID.
3. Have the trusted issuer or host rotate a file containing the raw compact ID token. Restrict file access to the worker and issuer, replace it atomically before expiry and keep it outside the sandbox and checkout.
4. Set `CAPSULE_VERCEL_OIDC_TOKEN_FILE` to that file's path on the worker. Set `CAPSULE_VERCEL_OIDC_POLICY_ID` if multiple policies could match. Start `capsule-bridge-worker --profile vercel --config worker.json`.

The worker rereads the file for every exchange. Configuring either variable selects this path exclusively. A policy ID alone, an unreadable file or a rejected exchange cannot fall through to ambient credentials. With both variables absent, the worker retains the existing `VERCEL_OIDC_TOKEN` or `VERCEL_TOKEN` path. Those values are static for the worker lifetime.

## Embedded worker

The host can request a fresh subject token directly instead of provisioning a file.

```ts
import { createVercelOidcProvider, vercelDriver } from "@capsule-sdk/bridge-worker";

export function ciDriver(teamId: string, projectId: string, issueIdToken: () => Promise<string>) {
  return vercelDriver({
    binding: { account: teamId, project: projectId },
    credentialProvider: createVercelOidcProvider({ teamId, subjectToken: issueIdToken })
  });
}
```

The provider uses [Vercel's token exchange](https://vercel.com/docs/oidc/policies#exchange-a-token) with the [public CLI client ID](https://github.com/vercel/authenticate-cli-action/blob/v1.0.0/action.yml). It posts only to the fixed HTTPS endpoint and rejects redirects. The HTTP timeout is 30 seconds. The host bounds its own issuer callback. The access token lifetime is capped at the documented ten minutes, measured from request start. A shorter `expires_in` takes precedence.

## Renewal contract

`CredentialProvider<T>.get(minValidityMs?)` returns a value with more than the requested remaining lifetime. `createRenewableCredentialProvider({ load, minValidityMs })` takes a loader returning `{ value, expiresAtMs }` with an absolute Unix time in milliseconds. Supply a fresh issuer credential on each load. The generic minimum defaults to zero. The Vercel provider defaults to 30 seconds. A caller can increase the configured minimum.

Each instance keeps one in-memory value. The next read inside the renewal window starts a single load shared by concurrent callers. Each caller checks its own minimum after the load. Failure discards the old value and returns a sanitized error. A later read can try again. No background timer runs, and credential renewal never replays a sandbox operation or extends an in-flight request.

After a Vercel API 401 or 403, the connector calls the provider's optional `invalidate(rejectedToken)`. The built-in provider forgets only a matching cached value. The next independent operation requests a fresh credential. A 403 may also indicate a policy denial. Rotating the issuer file alone does not revoke an issued token or stop a running sandbox.

Run `pnpm exec vitest run packages/bridge-worker/src/credentials.test.ts packages/bridge-worker/src/vercel.test.ts` for local coverage with synthetic tokens and intercepted HTTP. Live issuer policy and sandbox authorization require a separately provisioned environment.
