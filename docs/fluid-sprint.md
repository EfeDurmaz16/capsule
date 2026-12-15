# Fluid worker integration

Capsule owns cloud credentials, drive operations and the lifetime of paid workers. Fabric owns work admission, attempt identity and the accepted revision. These identifiers correspond to the shared Fabric sprint.

| ID  | Work                    | Integration prerequisites | Acceptance check                                                                            |
| --- | ----------------------- | ------------------------- | ------------------------------------------------------------------------------------------- |
| 33  | Renewable credentials   | None                      | Parallel requests share one refresh. Failure never falls back to a personal token.          |
| 34  | Vercel OIDC exchange    | 33                        | Exchange an external assertion with the selected team and policy. Refuse invalid responses. |
| 35  | Renewal                 | 34                        | Renew during a lease, including later lifecycle requests.                                   |
| 36  | Separate model access   | 35                        | Never use an exchanged infrastructure token for inference.                                  |
| 38  | Cloud federation        | 33,35                     | Exercise AWS, GCP and Azure exchanges against controlled transports.                        |
| 10  | Local and Vercel drives | 8,9,35                    | Read a fixed snapshot and write an independent fork. Enforce region and ownership.          |
| 18  | Safe reuse              | 35,16                     | Prevent reuse across execution or tenant boundaries.                                        |
| 17  | Predictive prewarm      | 18,6                      | Use observed demand and a hard cap. Do not provision speculatively by default.              |
| 19  | Scale down              | 17                        | Drain idle capacity without evicting a live checkout.                                       |

Fabric 8 and 9 cover immutable revisions and independent forks. Fabric 16 identifies a verified worker image. Fabric 6 estimates work duration. These are integration boundaries. Capsule can be used directly without running the Fabric daemon.

Only explicitly configured callers may provision capacity. Provider contract tests run offline. A passed test does not demonstrate IAM policy configuration, actual provider billing, or a live deployment. Avoid putting credentials in images, logs or workspaces. An expired assertion requires a fresh source assertion.

## Try the worker APIs

Use the built `@capsule-sdk/bridge-worker` package on Node.js 24. Start with local fixtures. Each API is opt in.

1. [Configure short lived credentials](worker-credentials.md) for a Vercel worker. Keep model access separate. [Other cloud exchanges](cloud-federation.md) return credentials to the caller, who must explicitly connect them to a service.
2. [Create a drive and fork a fixed revision](worker-drives.md). Start locally and keep the controller store outside the agent's workspace. A Linux container runtime must enforce a read only local mount.
3. [Set a worker ceiling](adaptive-compute.md), feed the controller observations and reconcile idle capacity. The ceiling covers one controller process. Speculation requires explicit authorization.

## Local regression suite

```sh
pnpm install --frozen-lockfile
pnpm --filter '@capsule-sdk/bridge-worker...' build
pnpm exec vitest run packages/bridge-worker
```

The suite uses controlled SDK responses, a local store and fixture assertions. It checks that a lost response cannot automatically repeat a detached command, that an unclaimed slot can recover from credential failure and that replaying a confirmed fork does not require a surviving parent.
