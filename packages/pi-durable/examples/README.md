# Docker recovery benchmark

## Try a real crash

From a Capsule source checkout with Node 22.19+ or 24, pnpm 10.32.1 and a Linux Docker engine, run

```sh
pnpm install --frozen-lockfile
pnpm --filter @capsule-sdk/pi-durable... build
cd packages/pi-durable
export PI_DOCKER_IMAGE=node@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
docker pull "$PI_DOCKER_IMAGE"
node dist/bin.js doctor "$PI_DOCKER_IMAGE"
node examples/crash.mjs "$PI_DOCKER_IMAGE"
```

The demo uses a scripted model, real Pi 1.10.0 Harness and SQLite, and real Docker. It checks write, edit, read, shell errors and cancellation, kills the Harness during a shell command and verifies the interrupted result, container ID, file hash, effect count and cleanup. Add `1000 8 /tmp/new-run.jsonl capsule` for eight independent lanes. Use `direct` as the last argument for a preattached Pi control. Pick a new output file for each run.

## What the timings include

Measure the same number of cycles and lanes with each mode. Compare recoveryMs from SIGKILL through verified IPC. The supervisor checks inventory before restarting. The direct control holds a provisioned workspace and connects lazily. Its openMs only times object creation.

Capsule checks the engine identity before and after observation. On a plain local Docker socket it resolves the current context each time and reads the Engine info endpoint. Overrides, TLS, remote endpoints and custom headers retain CLI identity checks. Failed authorization or malformed responses stop recovery. Container ownership and host limits share one inspect. Kernel limits, idle processes and daemon integrity are checked on every attachment.

Run `node --test integration/docker.mjs integration/migration.mjs` in the built package with the image variable above for conformance, differential, loss, isolation and rollback checks.
