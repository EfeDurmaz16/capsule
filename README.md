# Capsule

Capsule is a TypeScript SDK and CLI for running sandboxes, jobs, services, and machines across cloud providers and local runtimes. Pick an adapter, check what it supports, and run work through the same API.

[![CI](https://github.com/EfeDurmaz16/capsule/actions/workflows/ci.yml/badge.svg)](https://github.com/EfeDurmaz16/capsule/actions/workflows/ci.yml)

## Quickstart

Use Node.js 24 and pnpm 10.32.1. Build from this repository while the packages are unpublished.

```sh
git clone https://github.com/EfeDurmaz16/capsule.git
cd capsule
pnpm install --frozen-lockfile
pnpm --filter '@capsule-sdk/cli...' build
node packages/cli/dist/index.js emulate run --provider e2b --mode provider-http --json
```

The E2B SDK talks to a local emulator and reports sandbox creation and cleanup. You do not need Docker or a cloud account.

To run actual code, follow the [Docker CLI quickstart](packages/cli/README.md) or the [Docker SDK quickstart](packages/core/README.md). Use the [real provider quickstarts](docs/real-provider-quickstarts.md) for cloud credentials and cleanup steps.

## Providers

Capsule supports Docker, E2B, Daytona, Modal, Cloud Run, Cloudflare, Vercel, Neon, Kubernetes, Lambda, ECS, EC2, Fly Machines, and Azure Container Apps. See the [provider matrix](docs/provider-matrix.md) for available operations and limitations.

[Try the experimental Daytona worker pool locally](docs/bridge-protocol.md#try-the-worker-pool-locally).

## How it works

- Adapters declare what they support. An unsupported call returns a typed error.
- Capsule checks [policy](docs/policy-model.md) before supported provider calls.
- Enable [receipt capture](docs/execution-receipts.md) with `receipts: true`. It is off by default.
- `raw()` returns the native provider client. Calls through it skip Capsule's checks and receipts by design.

## More examples

- [Run the Nanocode HandProvider lifecycle against a Capsule fleet](examples/nanocode-hands/README.md)
- [Run Codex with HarnessAgent v2 and configure fleet capacity](docs/harness-agent.md)
- [Prepare Docker workers ahead of demand](docs/docker-warm-pool.md)
- [Run a Capsule worker for Fabric](docs/bridge-protocol.md)
- [Use renewable credentials, clone a drive and manage spare workers](docs/fluid-sprint.md)
- [Resume a Cloud Run or ECS deployment](examples/dual-deploy/README.md)
- [Create a preview environment](docs/preview-environments.md)

[CLI reference](docs/cli.md) · [API reference](docs/api-reference.md) · [Security](SECURITY.md) · [Contributing](docs/contributing.md) · [MIT](LICENSE)
