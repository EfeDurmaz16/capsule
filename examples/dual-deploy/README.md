# Deploy the same API to two local service emulators

Select Cloud Run or ECS with a config file. Both configs specify the same immutable API image. The same application entry point and retry command work for both targets. The two in-memory emulators implement only the provider HTTP operations used here. They report simulated readiness; they do not pull or run the image.

From the repository root, with Node 22.23+ and pnpm 10.32.1:

```sh
pnpm install --frozen-lockfile
pnpm --filter '@capsule-sdk/cloud-run...' --filter '@capsule-sdk/ecs...' build
cd examples/dual-deploy
node --test *.test.mjs
```

## Run one deployment

Choose `cloud-run.json` or `ecs.json` in both terminals. In the first terminal, start the emulator and wait for it to print its listening address:

```sh
node emulate.mjs cloud-run.json 8080
```

In a second terminal in the same example directory, use a fresh state file for this deployment. Keep that path for retries:

```sh
config=cloud-run.json
state=$(mktemp -d)/deploy.sqlite
node deploy.mjs "$config" "$state" http://127.0.0.1:8080
node deploy.mjs "$config" "$state" http://127.0.0.1:8080
```

Stop the emulator with Ctrl+C when finished.

Both commands print the same JSON with `serviceId`, `revision` and `status: "ready"`. The ECS config names a pre-registered task definition and container, which the emulator seeds from configuration. The binding checks the task definition's image because ECS deploys a task definition revision. Cloud Run accepts an image directly.

## What the interruption test measures

The acceptance test runs the deploy command in a child process. A proxy waits for the emulator to commit the create and return success, withholds the entire response, then the test kills the child with SIGKILL. It launches the **identical command** in a new process and checks the service identity, readiness, resource count and number of create requests. The ordinary deploy and replay exercise the same code without a fault.

| Target    | App code changes to switch | Create requests across crash and retries | Services after recovery | Manual recovery steps |
| --------- | -------------------------- | ---------------------------------------- | ----------------------- | --------------------- |
| Cloud Run | 0                          | 1                                        | 1                       | 0                     |
| ECS       | 0                          | 1                                        | 1                       | 0                     |

Capsule supplies the service deploy/status operations and real provider clients. The example adds a SQLite intent and provider-specific ownership and revision checks. Those bindings are part of the integration cost. The unchanged application entry point is [deploy.mjs](deploy.mjs).

Each deployment keeps one state file on a durable local filesystem. Its first writer records a unique owner before sending create. Later invocations only observe, verifying ownership and the configured revision before reporting ready. If the first process dies before sending create, or if an accepted resource disappears, the outcome remains unresolved. Inspect it before starting a new deployment. Editing the config or changing the endpoint requires a separate deployment. Stopping the emulator discards its simulated services.
