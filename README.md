<p align="center">
  <img src="assets/banner.svg" alt="Capsule: one governed layer for cloud runtimes" width="100%">
</p>

# Capsule

[![CI](https://github.com/EfeDurmaz16/capsule/actions/workflows/ci.yml/badge.svg)](https://github.com/EfeDurmaz16/capsule/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-111111.svg)](LICENSE)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6.svg)
![ESM](https://img.shields.io/badge/modules-ESM-111111.svg)
![Package status](https://img.shields.io/badge/npm-not_published_yet-666666.svg)

One TypeScript layer for running code across cloud runtimes: sandboxes, jobs, services, edge deploys, database branches, preview environments, and machines.

**[Run your first Docker sandbox](packages/core/README.md)** in a blank project using local npm tarballs. The example starts a container, runs `echo`, prints its output, and removes the container in a `finally` block.

**[Try the CLI from a blank project](packages/cli/README.md)** to exercise the E2B SDK against a local provider API emulator and inspect its JSON output. No cloud account is required.

Capsule does not pretend these providers are the same. Adapters declare a support level for every operation (`native`, `emulated`, `experimental`, `unsupported`), and anything a provider cannot do fails loudly with a typed error instead of being faked.

## Why Capsule

- **Capability negotiation.** `capsule.supports("edge.rollback")` and `capsule.supportLevel("database.branchCreate")` tell you before you call whether an operation is native, emulated, experimental, or unsupported on the chosen provider.
- **Policy before execution.** Network, filesystem, secrets, limits, cost, TTL, and approval policies are evaluated before the provider call, and the decision is recorded.
- **Execution receipts.** With receipt capture enabled (`receipts: true`; it is off by default), governed actions such as create, exec, run, deploy and delete produce a normalized record: provider, adapter, capability path, support level, timing, SHA-256 output hashes, resource ids, and the policy decision. Read-only coverage is uneven: some adapters record status and log reads, others return them without a receipt. Receipts can be persisted to JSONL or SQLite and composed into evidence bundles whose hashes and optional signatures can be verified.
- **Escape hatch, not a cage.** `raw()` returns the native provider client when you need the full API. Calls through it skip Capsule's checks and receipts by design.
- **Preview composition.** A database branch, an edge deploy, a service, and check jobs compose into one preview environment with URLs, a cleanup plan, and evidence.
- **Agent-ready.** `@capsule-sdk/ai` ships a code execution tool plus dependency-free tool descriptors for the Vercel AI SDK, OpenAI Agents/Responses, LangChain, Mastra, and CrewAI.

Use a provider SDK directly when you build for one provider and need its full native API. Use Capsule when an agent platform, CI system, preview controller, or internal tool has to operate across providers and prove what happened. The longer argument lives in the [manifesto](docs/manifesto.md) and the [comparison](docs/comparison.md) (including how Capsule differs from ComputeSDK, Terraform/Pulumi, Nitric/Encore, and plain provider SDKs).

## Infrastructure as code example

[Deploy a Neon-backed Cloud Run API with Terraform](examples/resumable-preview/terraform/README.md). Capsule provides the preview app and verifies the deployed revision and database branch. A credential-free plan test checks that an image rollout updates only the Cloud Run service.

[Plan a Neon branch and a Cloud Run API](examples/resumable-preview/README.md) from the [sample configuration](examples/resumable-preview/config.example.json). Try `plan` locally without credentials. With your test projects configured, `apply` provisions the preview and verifies that the serving revision queries its assigned branch. Repeating `apply` with the same state recovers a branch created before an interruption. `destroy` removes the owned resources.

## How Capsule Works

Every operation through Capsule follows a governed path:

```mermaid
flowchart LR
  caller[Caller or agent tool]
  capsule[Capsule facade]
  capability[Capability check]
  policy[Policy evaluation]
  adapter[Adapter operation]
  provider[Provider API or runtime]
  receipt[Operation receipt]
  store[Optional receipt store]

  caller --> capsule
  capsule --> capability
  capability -->|unsupported| denied[UnsupportedCapabilityError]
  capability -->|supported| policy
  policy -->|denied| violation[PolicyViolationError]
  policy -->|allowed| adapter
  adapter --> provider
  provider --> adapter
  adapter --> receipt
  receipt --> store
  adapter --> caller
```

1. **Capability check** - Is the operation supported on this adapter? (native/emulated/experimental/unsupported)
2. **Policy evaluation** - Network, filesystem, secrets, limits, cost, TTL, approval policies
3. **Adapter execution** - Provider-specific implementation
4. **Receipt generation** - Normalized evidence record with SHA-256 hashes
5. **Optional persistence** - JSONL or SQLite storage

## Status

Capsule is pre-1.0 and **not published to npm yet**. The `@capsule-sdk/*` package names in this README are the package names configured for the first release; today you run Capsule from this repository. You need Node 22 or later and pnpm 10 (`@capsule-sdk/store-sqlite` needs Node 24, and building the bridge worker executable needs Node 26):

```bash
git clone https://github.com/EfeDurmaz16/capsule.git
cd capsule
pnpm install
pnpm build

# credential-free examples (mock adapters, no provider accounts needed)
pnpm --filter @capsule-sdk/example-capability-check start
pnpm --filter @capsule-sdk/example-policy-receipts start

# Docker-backed examples (require a local Docker daemon)
pnpm --filter @capsule-sdk/example-sandbox-docker start

# the CLI, run from the repository root: doctor and examples read the workspace from the working directory
node packages/cli/dist/index.js doctor
node packages/cli/dist/index.js examples run capability-check
node packages/cli/dist/index.js run --image debian:bookworm-slim -- echo hello   # any image your Docker engine already has

# the Fabric bridge worker: Docker profile smoke on a local image, then the single executable (Node 26)
pnpm bridge:docker-smoke --image debian:bookworm-slim --execs 3
pnpm bridge:sea && pnpm bridge:artifact-smoke
```

`pnpm --filter @capsule-sdk/cli exec node dist/index.js <command>` also works, but it runs in `packages/cli`, so `doctor` reports the workspace as missing files and `examples list` is empty there.

After the first npm release the install will be the usual per-adapter form:

```bash
pnpm add @capsule-sdk/core @capsule-sdk/docker
```

For resumable Cloud Run and ECS service creation, set `deploymentStatePath` on `Capsule` and pass a stable `idempotencyKey` to `service.deploy`. Repeat the same call after an interruption. The SDK checks the existing service before returning its ready revision. Try the [local interruption example](examples/dual-deploy/README.md).

For a resumable Docker sandbox, set `sandboxStatePath` on `Capsule` and call `sandbox.create` with a stable `idempotencyKey`, explicit name and digest-pinned image. Repeat the same call with the same private state file and trusted Docker Engine. Capsule returns the existing owned sandbox after observing it running. If the container is missing, stopped or ambiguous, Capsule reports an unresolved outcome and does not create or start another container.

```ts
const capsule = new Capsule({ adapter: docker(), sandboxStatePath: "./private/intents.sqlite" });
const sandbox = await capsule.sandbox.create({ name: "worker", image: imageDigest, idempotencyKey: "worker-1" });
```

The state file is local SQLite. Use a private directory on a filesystem that supports SQLite locking, and keep the adapter's Engine target stable while a call is running. An intent claimed before a crash can remain unresolved even if the provider never accepted the request. Preserve the file and use the same call to observe again. The [Docker example](examples/sandbox-docker/durable.mjs) uses an image already on the Engine.

For a Docker worker pool, import `dockerWorkerPool` from `@capsule-sdk/docker` and configure its private `sandboxStatePath` and trusted `engineId`. Persist each request with its original `requestedAtMs`, `ttlMs` and sandbox specification. Call `pool.reconcile(request)` on controller ticks and after a restart. Before expiry it observes or provisions the worker. After expiry it drains the owned container. The controller must keep ticking for cleanup to run. To drain early, call `pool.release(request.sandbox.idempotencyKey)` using the same owner and engine.

For single-use containers that are ready before demand arrives, see [Docker warm pools](docs/docker-warm-pool.md). A shared capacity limit covers idle, checked out, starting and draining workers.

If every worker needs the same executable, [prebuild a local Docker image](docs/docker-worker-prebuild.md) and pass its verified manifest digest to the pool.

For a trusted Linux worker image with `/bin/cat`, pass `{ sandboxLimits: { cpu: 0.25, memoryMb: 64, pids: 16 } }` to `docker()` or as the second argument to `dockerWorkerPool()`. Docker must support private cgroup v2 namespaces with the standard 100 ms CPU period. Capsule checks Docker configuration and reads the three kernel limits after startup, on recovery and before each sandbox command. A mismatch blocks admission or execution. Keep the same limits on retries and release a recovered worker that fails verification. The check assumes a trusted image and Engine, including the entrypoint that runs before verification. Memory is in MiB and the PID cap counts threads. These options apply to sandboxes only.

With `node:22-alpine` cached locally, run `CAPSULE_DOCKER_LIMITS_SMOKE=1 pnpm exec vitest run packages/docker/src/sandbox-limits.test.ts` to verify the limits, change the PID cap and check that the next command is refused.

Install only the adapters you use. `@capsule-sdk/mock` is for tests and examples; it never calls real provider APIs. The full release gate is tracked in [release operations](docs/release-rollback.md).

### Verification status

Honest accounting of what has actually been exercised:

- Every adapter passes the shared guard-only contract checks (capability declarations and fail-closed unsupported paths) plus unit tests against fake clients and the installed SDK exception classes; nothing in CI talks to a cloud provider. Docker sandbox and Cloud Run and ECS service recovery tests use loopback provider fixtures.
- Docker is the one provider exercised for real: CI runs the bridge worker's Docker profile against the runner's engine on a digest-pinned busybox (`pnpm bridge:docker-smoke --require`, the `bridge-docker-smoke` job), and the adapter has a runnable local end-to-end check (`pnpm --filter @capsule-sdk/example-sandbox-docker e2e`) covering sandbox create, exec, files, job run, receipts, and cleanup against a local daemon.
- The cloud adapters (E2B, Daytona, Modal, Cloud Run, Cloudflare, Vercel, Neon, Kubernetes, Lambda, ECS, EC2, Fly, Azure Container Apps) implement the real provider APIs but have not yet been verified against live accounts. Each has a gated live test (see [live tests](docs/live-tests.md)) and an open tracking issue labeled `needs-verification`; treat those adapters as unverified until their issue closes with live evidence.

## Package Structure

Capsule is a pnpm monorepo with focused packages:

```mermaid
flowchart TB
  core["@capsule-sdk/core<br/>facade, types, policy, receipts"]
  cli["@capsule-sdk/cli<br/>inspection and local workflows"]
  ai["@capsule-sdk/ai<br/>framework tool helpers"]
  presets["@capsule-sdk/presets<br/>spec and policy factories"]
  preview["@capsule-sdk/preview<br/>multi-resource orchestration"]
  stores["@capsule-sdk/store-jsonl<br/>@capsule-sdk/store-sqlite"]
  adapters["provider adapters<br/>Docker, E2B, Daytona, Modal,<br/>Cloud Run, Kubernetes, ECS, Fly,<br/>Azure, Cloudflare, Vercel,<br/>Lambda, Neon, EC2"]
  providers["provider APIs and runtimes"]

  cli --> core
  ai --> core
  presets --> core
  preview --> core
  core --> adapters
  adapters --> providers
  core --> stores
```

## Domains

Each domain is a namespace on the `Capsule` facade with its own spec types:

```ts
await capsule.sandbox.create({ image: "node:22" }); // interactive execution
await capsule.job.run({ image: "node:22", command: ["node", "-e", "console.log(1)"] }); // one-shot runs
await capsule.service.deploy({ name: "api", image: "example/api:latest" }); // long-running services
await capsule.edge.deploy({ name: "worker", runtime: "workers" }); // edge functions
await capsule.database.branch.create({ project: "app", name: "pr-42" }); // database branches
await capsule.preview.create({ name: "pr-42" }); // composed preview environments
await capsule.machine.create({ name: "runner", image: "ubuntu-24.04" }); // raw VMs
```

## Provider Matrix

Which domains actually work on which provider. Support levels are declared by each adapter; `unsupported` operations throw `UnsupportedCapabilityError` instead of pretending.

| Provider             | Package                   | Sandbox     | Job         | Service     | Edge        | Database    | Preview     | Machine     |
| -------------------- | ------------------------- | ----------- | ----------- | ----------- | ----------- | ----------- | ----------- | ----------- |
| Docker               | `@capsule-sdk/docker`     | native      | native      | unsupported | unsupported | unsupported | unsupported | unsupported |
| E2B                  | `@capsule-sdk/e2b`        | native      | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported |
| Daytona              | `@capsule-sdk/daytona`    | native      | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported |
| Modal                | `@capsule-sdk/modal`      | native      | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported |
| Cloud Run            | `@capsule-sdk/cloud-run`  | unsupported | native      | native      | unsupported | unsupported | unsupported | unsupported |
| Cloudflare Workers   | `@capsule-sdk/cloudflare` | unsupported | unsupported | unsupported | native      | unsupported | unsupported | unsupported |
| Vercel               | `@capsule-sdk/vercel`     | unsupported | unsupported | unsupported | native      | unsupported | unsupported | unsupported |
| Neon                 | `@capsule-sdk/neon`       | unsupported | unsupported | unsupported | unsupported | native      | unsupported | unsupported |
| Kubernetes           | `@capsule-sdk/kubernetes` | unsupported | native      | native      | unsupported | unsupported | unsupported | unsupported |
| Lambda               | `@capsule-sdk/lambda`     | unsupported | native      | unsupported | unsupported | unsupported | unsupported | unsupported |
| ECS/Fargate          | `@capsule-sdk/ecs`        | unsupported | native      | native      | unsupported | unsupported | unsupported | unsupported |
| EC2                  | `@capsule-sdk/ec2`        | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | native      |
| Fly Machines         | `@capsule-sdk/fly`        | unsupported | native      | unsupported | unsupported | unsupported | unsupported | native      |
| Azure Container Apps | `@capsule-sdk/azure`      | unsupported | native      | native      | unsupported | unsupported | unsupported | unsupported |

Every adapter above is a real SDK- or API-backed integration. `@capsule-sdk/mock` additionally models eleven of them (E2B, Daytona, Modal, Cloud Run, Vercel, Cloudflare, Neon, Lambda, ECS, Kubernetes, and EC2) with fake objects and receipts for tests and examples. Every provider's `Preview` column reads `unsupported` because previews are composed from the other domains by `@capsule-sdk/preview` rather than provided natively; see [preview environments](docs/preview-environments.md). Remaining per-provider gaps are listed in the [provider matrix](docs/provider-matrix.md).

### Domain Coverage by Provider

```mermaid
flowchart LR
  subgraph Providers["Providers"]
    D[Docker]
    E[E2B]
    Da[Daytona]
    M[Modal]
    CR[Cloud Run]
    K8s[Kubernetes]
    ECS[ECS]
    L[Lambda]
    CF[Cloudflare]
    V[Vercel]
    N[Neon]
    EC2[EC2]
    F[Fly]
    AZ[Azure]
  end

  subgraph Domains["Domains"]
    SB[Sandbox]
    JB[Job]
    SV[Service]
    ED[Edge]
    DB[Database]
    PV[Preview]
    MC[Machine]
  end

  D --> SB
  D --> JB
  E --> SB
  Da --> SB
  M --> SB
  CR --> JB
  CR --> SV
  K8s --> JB
  K8s --> SV
  ECS --> JB
  ECS --> SV
  L --> JB
  CF --> ED
  V --> ED
  N --> DB
  EC2 --> MC
  F --> JB
  F --> MC
  AZ --> JB
  AZ --> SV
```

## Capabilities

```ts
capsule.supports("sandbox.exec"); // boolean
capsule.supportLevel("service.deploy"); // "native" | "emulated" | "experimental" | "unsupported"
capsule.capabilities(); // full declared map
capsule.adapterName();
capsule.raw(); // native provider client, bypasses all Capsule checks
```

Details: [capability model](docs/capability-model.md).

## Policy and Receipts

Policies run before runtime actions and their decision is embedded in the receipt. Receipts record what Capsule observed: they are normalized, hashable, optionally signed, and persistable through `@capsule-sdk/store-jsonl` or `@capsule-sdk/store-sqlite`. They are evidence of observation, not absolute truth.

Details: [policy model](docs/policy-model.md), [execution receipts](docs/execution-receipts.md), [security model](docs/security-model.md).

## Presets

Presets are spec and policy factories for common shapes. They do not execute anything and they carry the capability paths a caller should check first:

```ts
import { Capsule, nodeSandboxPreset } from "@capsule-sdk/core";
import { docker } from "@capsule-sdk/docker";

const preset = nodeSandboxPreset({ timeoutMs: 30_000, secretEnv: ["NPM_TOKEN"] });

const capsule = new Capsule({ adapter: docker(), policy: preset.policy, receipts: true });

for (const path of preset.capabilityPaths) {
  if (!capsule.supports(path)) throw new Error(`Adapter does not support ${path}`);
}

const sandbox = await capsule.sandbox.create(preset.spec);
```

Core ships `nodeSandboxPreset`, `nodeJobPreset`, `ciJobPreset`, `dockerLocalAgentPreset`, `httpServicePreset`, `edgeWorkerPreset`, `previewDatabaseBranchPreset`, `previewEnvironmentPreset`, and `costLimitedPreviewPreset`, plus `validatePresetAgainstPolicy` for structured policy findings. Provider-oriented compositions such as `flyVercelNeonPreviewPreset`, `cloudflareNeonPreviewPreset`, and `vercelNeonPreviewPreset` live in `@capsule-sdk/presets`, which also exports a `presetCatalog` for discovery.

## CLI

```bash
capsule init --adapter docker --out-dir .
capsule doctor
capsule capabilities --adapter neon
capsule emulate list
capsule emulate run --provider neon --mode model
capsule emulate run --provider neon --mode provider-http
capsule examples run capability-check
capsule policy explain --adapter docker --capability job.run --policy-file policy.json --spec-file job-spec.json
capsule receipt verify --receipt-file .capsule/receipts.jsonl
capsule receipt inspect --receipt-file .capsule/receipts.jsonl
capsule preset list
capsule preset explain node-sandbox
capsule preview plan --config-file preview.json
capsule preview create --config-file preview.json --cleanup-file .capsule/preview-cleanup.json
```

`capsule doctor` checks this machine: Node support, Docker availability, `capsule.config.json`, and provider credential env vars without printing secret values. It exits 0 when the selected adapter is ready; `--provider` (or `--adapter`) filters the credential diagnostics to one provider. `capsule receipt inspect` pretty-prints stored receipts (optionally one `--id`) without validating them. `capsule preset list` and `capsule preset explain <id>` browse the preset catalog. `capsule preview plan` compiles a config into a side-effect-free dry-run report. Report commands take `--json` for automation. `capsule run` keeps the program's stdout and stderr apart and exits with its code; the receipt goes to stderr as one line, or to `--receipt-file`. Parsing is strict: an unknown command or option exits 2 instead of falling back. Run `capsule --help` for the full command list. Exit codes, JSON shapes, and streams are documented in [`docs/cli.md`](docs/cli.md).

`capsule emulate` exercises selected Capsule operations with fixed local inputs. The `model` mode uses in-process test adapters. The `provider-http` mode drives the real adapters over loopback and reports receipts marked as emulated.

Until the npm release, `capsule` here means `node packages/cli/dist/index.js` run from the repository root after `pnpm build`; `examples` reads the workspace from the working directory. `capsule init` scaffolds a `capsule.config.json`. Commands read it from the working directory and apply its `adapter`, `receipts.path`, and `policyFile` when the matching flag is not passed; explicit flags always override the config file. The scaffolded policy sets `secrets.allowed` to `[]`, which denies every environment key by default until you add keys to it.

The selected policy (`--policy-file`, or `policyFile` from the config) is enforced on every execution command, including each preview child, not only by `capsule policy explain`. A policy file that is missing or malformed fails before any provider is created. An unknown adapter name from a flag or the config fails and lists the valid names; only an omitted adapter falls back to Docker. The `neon` commands select Neon when no adapter is set and reject a contradictory `--adapter` or config adapter instead of rerouting.

Use a [Docker sandbox JSON file](docs/cli.md#run-a-docker-sandbox-from-json) to run one command inside a request-owned container. Use a [Kubernetes Job JSON file](docs/cli.md#submit-a-kubernetes-job-from-json) to submit batch work to a selected namespace. Use a [Lambda invocation JSON file](docs/cli.md#invoke-an-existing-lambda-function-from-json) to invoke an existing function.

Cloud Run, Azure Container Apps, ECS, and Kubernetes support [schema-driven service deployment](docs/cli.md#deploy-a-service-from-json). Get the provider's JSON Schema with `capsule service schema --adapter <name> --json`, write a deployment file, and pass it to `capsule service deploy --config-file`.

## Packages

| Package                                                 | What it is                                                                                            |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `@capsule-sdk/core`                                     | Domain types, the `Capsule` facade, capabilities, policy, receipts, errors, presets, adapter contract |
| `@capsule-sdk/*`                                        | One real adapter per provider (see the matrix above), plus `adapter-mock` for tests                   |
| `@capsule-sdk/ai`                                       | Code execution tool and tool descriptors for AI frameworks                                            |
| `@capsule-sdk/preview`                                  | Preview environment composition, cleanup plans, evidence bundles                                      |
| `@capsule-sdk/presets`                                  | Provider-oriented spec factories                                                                      |
| `@capsule-sdk/store-jsonl`, `@capsule-sdk/store-sqlite` | Receipt persistence                                                                                   |
| `@capsule-sdk/cli`                                      | The `capsule` CLI                                                                                     |
| `@capsule-sdk/bridge-worker`                            | `capsule-bridge-worker`: a provider worker for Fabric's bridge protocol v1 (fixture and local Docker) |

## Fabric Bridge Worker

`@capsule-sdk/bridge-worker` ships `capsule-bridge-worker`, the provider worker [Fabric](https://github.com/EfeDurmaz16/fabric) spawns to run governed sandbox actions over framed stdio (bridge protocol v1). It serves one capability profile per process: `fixture`, a deterministic in-memory provider, or `docker`, a local engine.

```bash
pnpm build
node packages/bridge-worker/dist/bin.js --profile fixture --config worker.json
node packages/bridge-worker/dist/bin.js --profile docker --config worker.json --receipts receipts.jsonl

pnpm bridge:docker-smoke --image debian:bookworm-slim   # proves the Docker profile on your engine; the worker never pulls
pnpm bridge:sea                                          # one executable with no Node on the host; needs Node 26 (--build-sea)
pnpm bridge:artifact-smoke                               # replays every shared scenario against that executable with an empty PATH
```

The protocol, the shared fixtures under `protocol/bridge/v1`, and how the worker applies the rules are in [Fabric bridge protocol](docs/bridge-protocol.md).

## Known Limitations

- Capsule is not a sandbox by itself; isolation comes from the provider. Local Docker is not safe for hostile untrusted code by default.
- Policy enforcement depends on adapter and provider support; unsupported enforcement is reported, not silently assumed.
- Receipts are not signed attestations yet unless you configure a signer.
- Known limits and the evidence class of each test layer are listed in the [roadmap](docs/roadmap.md#known-limits).
- Hosted persistence, auth, dashboards, queues, and server APIs are intentionally outside core.

## Docs

Start here:

- [Architecture](docs/architecture.md) and [domain references](docs/domains.md)
- [Adapter contract](docs/adapter-contract.md) and [adding a provider adapter](docs/adding-provider-adapter.md)
- [Capability model](docs/capability-model.md), [policy model](docs/policy-model.md), [execution receipts](docs/execution-receipts.md)
- [Real provider quickstarts](docs/real-provider-quickstarts.md) and [live provider tests](docs/live-tests.md)
- [Provider matrix](docs/provider-matrix.md)
- [Security model](docs/security-model.md)
- [Manifesto](docs/manifesto.md), [comparison](docs/comparison.md), [roadmap](docs/roadmap.md)
- [API reference](docs/api-reference.md) (generated by `pnpm docs:api`)
- Everything else: [docs/](docs/), including ADRs under [docs/adr/](docs/adr/README.md)

## Development

```bash
pnpm install
pnpm build
pnpm test
pnpm typecheck
pnpm format:check
pnpm docs:api:check     # docs/api-reference.md is generated; regenerate with pnpm docs:api
pnpm capsule:gap:check  # docs/provider-matrix.md is generated; regenerate with pnpm capsule:gap
```

CI runs those plus the release audit, benchmark bounds, and the bridge worker artifact and Docker smoke jobs; the full list is in [contributing](docs/contributing.md#ci-gates). Adapter contributions should include a capability map, docs, and the shared contract tests.

## License

[MIT](LICENSE)
