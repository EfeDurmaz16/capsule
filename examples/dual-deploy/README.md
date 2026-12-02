# Deploy the same API to two local service emulators

Select Cloud Run or ECS with a config file. Both configs specify the same immutable API image. The same application entry point and retry command work for both targets. The two in-memory emulators implement only the provider HTTP operations used here. They report simulated readiness; they do not pull or run the image.

## Try it from a blank npm project

Before the first npm release, build and pack the SDK from this checkout. Use Node.js 22.23+ and pnpm 10.32.1. From the Capsule repository root:

```sh
example="$PWD/examples/dual-deploy"
archives=$(mktemp -d)
pnpm install --frozen-lockfile
pnpm --filter '@capsule-sdk/cloud-run...' --filter '@capsule-sdk/ecs...' build
pnpm --filter @capsule-sdk/core --filter @capsule-sdk/cloud-run --filter @capsule-sdk/ecs pack --pack-destination "$archives"
```

Install the tarballs in a fresh project. Copy the local emulator fixtures, app entry point, configs and tests from the example:

```sh
app=$(mktemp -d)
cd "$app"
npm init -y
npm install "$archives"/capsule-sdk-core-*.tgz "$archives"/capsule-sdk-cloud-run-*.tgz "$archives"/capsule-sdk-ecs-*.tgz
cp "$example"/*.mjs "$example"/cloud-run.json "$example"/ecs.json .
node --test *.test.mjs
pwd
```

The tests exercise the installed SDK packages. Use the printed app directory in both terminals below. Once the SDK release containing this feature is on npm, the equivalent install command is `npm install @capsule-sdk/core @capsule-sdk/cloud-run @capsule-sdk/ecs`.

## Run one deployment

Choose `cloud-run.json` or `ecs.json` in both terminals. In the first terminal, start the emulator and wait for it to print its listening address:

```sh
node emulate.mjs cloud-run.json 0 | tee emulator.url
```

In a second terminal in the same example directory, use a fresh state file for this deployment. Keep that path for retries:

```sh
config=cloud-run.json
state=$(mktemp -d)/deploy.sqlite
endpoint=$(cat emulator.url)
node deploy.mjs "$config" "$state" "$endpoint"
node deploy.mjs "$config" "$state" "$endpoint"
```

Stop the emulator with Ctrl+C when finished.

Both commands print the same JSON with `serviceId`, `revision` and `status: "ready"`. The ECS config names a pre-registered task definition and container, which the emulator seeds from configuration. The SDK adapter checks the task definition's image because ECS deploys a task definition revision. Cloud Run accepts an image directly.

## What the interruption test measures

The acceptance test runs the deploy command in a child process. A proxy waits for the emulator to commit the create and return success, withholds the entire response, then the test kills the child with SIGKILL. It launches the **identical command** in a new process and checks the service identity, readiness, resource count and number of create requests. The ordinary deploy and replay exercise the same code without a fault.

| Target    | App code changes to switch | Create requests across crash and retries | Services after recovery | Manual recovery steps |
| --------- | -------------------------- | ---------------------------------------- | ----------------------- | --------------------- |
| Cloud Run | 0                          | 1                                        | 1                       | 0                     |
| ECS       | 0                          | 1                                        | 1                       | 0                     |

## Use the SDK in an application

Configure the adapter and a durable local state path once. Keep the same key for every attempt at one logical deployment:

```js
const capsule = new Capsule({ adapter, deploymentStatePath: "./deployments.sqlite" });
const deployment = await capsule.service.deploy({
  name: "api",
  image: config.image,
  idempotencyKey: "deploy-api-v1"
});
```

The SDK commits the intent before sending create. On replay it looks up the service through the configured provider and checks its ownership, image and revision before returning ready. A verified service that is still rolling out returns `deploying`; repeat the call to check its progress. The SDK manages the ownership labels, SQLite queries and provider-specific checks. Both targets use this [entry point](deploy.mjs).

Retain the state file on durable local storage between processes. When intent exists but the provider has no matching service (including a crash before create was sent), replay observes without issuing another create. Inspect that deployment before starting another. A key identifies one immutable creation request within that file. Use `service.update` for a new rollout on an existing service. Stopping the emulator discards its simulated services. The previous example-only SQLite format is rejected to prevent an accidental second create.

## Run a deploy from an HTTP backend

With the emulator already running, start the [local backend](deploy-backend.mjs) in the example directory. Use the same provider config as the emulator.

```sh
config=cloud-run.json
state=$(mktemp -d)/deploy.sqlite
node deploy-backend.mjs "$config" "$state" "$(cat emulator.url)" 8081
```

From a separate terminal, send the same request twice. Keep the key and state path for the lifetime of this logical deployment.

```sh
curl --fail -X POST -H 'Idempotency-Key: api-release-1' http://127.0.0.1:8081/deploy
curl --fail -X POST -H 'Idempotency-Key: api-release-1' http://127.0.0.1:8081/deploy
```

The backend owns the SDK call and keeps awaiting it if the HTTP client disconnects. The client can repeat the call with the same key to get the service status. The state journal lets a later process observe an accepted create while the provider retains the service. A process exit ends the in-process operation and recovery of an unresolved create still requires a replay. The example server only listens on loopback.

The backend tests wait for each emulator to accept CreateService, hold the provider response, disconnect the HTTP client, and then release the provider response. They check the original SDK call reaches ready after disconnect and that replay returns the same service and revision with one create request.
