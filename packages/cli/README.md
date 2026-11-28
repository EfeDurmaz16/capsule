# @capsule-sdk/cli

Use the CLI to inspect provider capabilities and exercise provider integrations from a terminal or an agent that consumes JSON.

## Install after the first npm release

In a Node.js 22+ project, run `npm install --save-dev @capsule-sdk/cli`. npm installs the provider adapters as dependencies. Continue with [Run an emulator](#run-an-emulator).

## Try the CLI before publication

From the Capsule checkout, use Node.js 22+ and pnpm 10.32.1 to pack the CLI with its workspace dependencies. npm installs the remaining third-party dependencies.

```sh
pnpm install --frozen-lockfile
pnpm --filter '@capsule-sdk/cli...' build
archives=$(mktemp -d)
pnpm --filter-prod '@capsule-sdk/cli...' pack --pack-destination "$archives"
```

If you already have the tarballs, set `archives` to their absolute directory path and start here.

```sh
demo=$(mktemp -d)
cd "$demo"
npm init -y
npm install "$archives/"*.tgz
```

## Run an emulator

Inspect the available operations and run the E2B lifecycle against a local API emulator. The commands use the installed binary in the new app.

```sh
./node_modules/.bin/capsule emulate list --provider e2b --json
./node_modules/.bin/capsule emulate run --provider e2b --mode provider-http --json
```

The report includes `sandbox.create` and `sandbox.destroy`, their HTTP requests, and the resulting receipts. The E2B SDK talks to a loopback server with synthetic credentials. The server models the sandbox lifecycle in memory. To execute a command inside a real container, follow the [Docker SDK quickstart](https://github.com/EfeDurmaz16/capsule/blob/main/packages/core/README.md).
