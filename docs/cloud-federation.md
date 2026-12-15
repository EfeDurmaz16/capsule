# Worker-side cloud federation

Use a separate provider instance for each trusted tenant, workload and permission scope. The host supplies an OIDC ID token source and deployment configuration. Keep both outside bridge messages and sandbox input. Bind issuer, subject, audience and minimum permissions at the cloud provider. The worker checks compact JWT syntax. The destination verifies the identity and authorizes the grant.

```ts
import {
  createAwsWebIdentityProvider,
  createAzureFederatedIdentityProvider,
  createGcpWorkloadIdentityProvider,
  type CredentialProvider
} from "@capsule-sdk/bridge-worker";

// Configure each source for the audience expected by its own cloud trust policy.
declare const forAws: CredentialProvider<string>;
declare const forGoogle: CredentialProvider<string>;
declare const forAzure: CredentialProvider<string>;

const aws = createAwsWebIdentityProvider({
  assertion: forAws,
  region: "eu-west-1",
  roleArn: "arn:aws:iam::123456789012:role/build",
  roleSessionName: "build-42",
  durationSeconds: 900
});
const google = createGcpWorkloadIdentityProvider({
  assertion: forGoogle,
  audience: "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/build/providers/issuer",
  scopes: ["https://www.googleapis.com/auth/devstorage.read_only"]
});
const azure = createAzureFederatedIdentityProvider({
  assertion: forAzure,
  tenantId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  clientId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
  scope: "https://management.azure.com/.default"
});
```

- [AWS regional STS](https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRoleWithWebIdentity.html) returns `accessKeyId`, `secretAccessKey` and `sessionToken` from `await aws.get()`. Pass all three to the request signer. Only commercial AWS endpoints and the standard STS XML response are supported. The requested session defaults to 900 seconds.
- [Google STS](https://docs.cloud.google.com/iam/docs/reference/sts/rest/v1/TopLevel/token) returns a federated access token from `await google.get()`. Grant the workload principal direct IAM access. The global pool provider resource names the exchange audience. [Service account impersonation](https://docs.cloud.google.com/iam/docs/workload-identity-federation) would require a separate grant.
- [Microsoft Entra](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow#third-case-access-token-request-with-a-federated-credential) returns an application access token from `await azure.get()`. Configure a federated identity credential on the app. Use public cloud tenant and client GUIDs and one resource's `/.default` scope.

Call `get(minValidityMs)` immediately before the host operation. Each instance shares one in-flight renewal and caches credentials in memory until the remaining validity reaches the requested minimum or 30 seconds, whichever is greater. The assertion source must supply more than 15 seconds of remaining validity. Exchange requests use form POST, fixed provider destinations, a 10-second timeout, a 64 KiB response limit and no redirects. Failed renewals reject without returning previous credentials or exposing raw errors. Never log the returned values.

These are opt-in host APIs. They do not install trust policies, issue the initial assertion, sign requests or change existing driver authentication. Run `pnpm exec vitest run packages/bridge-worker/src/federation.test.ts` for mocked request, renewal and rejection checks. Live IAM policies and provider acceptance require separate validation.
