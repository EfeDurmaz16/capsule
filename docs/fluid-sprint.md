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
