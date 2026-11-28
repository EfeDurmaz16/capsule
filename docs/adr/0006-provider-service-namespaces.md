# 0006. Group cloud adapters by provider and service

Status: Proposed

## Context

Capsule adapters correspond to service APIs. EC2, ECS and Lambda have different resource models, permissions and runtime guarantees. Developers also need a consistent way to discover those adapters by cloud. The current SDK starts at the service package, for example `@capsule-sdk/ecs`. The CLI accepts flat service names and those names already appear in persisted configuration and operation records.

## Proposal

Add a provider-oriented spelling for discovery and configuration. Preserve the existing service packages and their public named exports.

| Public target   | Proposed TypeScript call | Existing import remains supported        |
| --------------- | ------------------------ | ---------------------------------------- |
| `aws.ec2`       | `aws.ec2(options)`       | `ec2` from `@capsule-sdk/ec2`            |
| `aws.ecs`       | `aws.ecs(options)`       | `ecs` from `@capsule-sdk/ecs`            |
| `aws.lambda`    | `aws.lambda(options)`    | `lambda` from `@capsule-sdk/lambda`      |
| `gcp.gce`       | `gcp.gce(options)`       | `gce` from `@capsule-sdk/gce`            |
| `gcp.cloud-run` | `gcp.cloudRun(options)`  | `cloudRun` from `@capsule-sdk/cloud-run` |

Proposed aggregate usage after the namespace packages ship:

```ts
import { aws } from "@capsule-sdk/aws";
import { Capsule } from "@capsule-sdk/core";

const capsule = new Capsule({ adapter: aws.ecs(existingEcsOptions) });
```

Keep the aggregate packages optional. Each aggregate depends on the service packages it re-exports, so installing it installs that cloud's adapter dependencies. An application that wants one service keeps installing its service package. Provide targeted subpath exports such as `@capsule-sdk/aws/ecs` for import-time isolation inside an application that already uses the aggregate. Advertise that distinction in package READMEs. [Node.js subpath exports](https://nodejs.org/api/packages.html#subpath-exports)

Expose callable aliases of the existing factories and re-export existing types. Each service still owns its options, credentials, validation and guarantees. Creating an AWS namespace does not grant access to multiple AWS services or share credentials automatically. An aggregate import must instantiate no provider clients and perform no credential lookup or I/O.

## Compatibility and sequencing

1. Introduce a table of provider families, canonical service names, legacy names and CLI availability. Resolve a qualified CLI name to the existing factory key before capability and policy checks. Use the same lookup for completion and error suggestions. Preserve stored adapter identities, trace dimensions and receipt fields.
2. Add aliases only where the CLI supports the actual service. GCE is an SDK target on the current base. Include `gcp.gce` in discovery with SDK availability, and wait for a real GCE CLI factory before permitting execution through that spelling.
3. Add the optional aggregate packages after the first public service packages and their install behavior have been validated. Add each new package to release metadata, pack budgets and package-export tests. Keep all existing imports and CLI configuration valid throughout.
4. Keep policy and options on individual operations and services. Applying a public access, expiry or isolation requirement uses the selected service's native controls or a verified implementation with defined lifecycle semantics. Provider-family naming alone gives no guarantee about an operation.

## Acceptance

- An external TypeScript fixture imports each service through its existing package and the namespace facade. Both produce equal adapter identity and capabilities.
- The packaged aggregate and each subpath import without a configured cloud account and without creating an SDK client. A separate consumer that installs only `@capsule-sdk/ecs` has neither the aggregate nor its sibling adapters.
- The old CLI spelling `ecs` and the new `aws.ecs` select the same adapter, policy and result schema in a loopback test. Unknown names and unsupported CLI targets fail before provider requests.
- Existing persisted configuration and receipt fixtures remain readable. GCE discovery reflects which entry points actually work.

[Adapter-first boundaries](0003-adapter-first-provider-boundaries.md)
