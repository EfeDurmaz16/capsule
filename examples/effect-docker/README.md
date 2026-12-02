# Capsule Docker sandboxes in an Effect backend

Use [`runSandbox`](./run-sandbox.ts) when an Effect request owns a Docker sandbox. The acquire step waits for the sandbox handle. The use step passes Effect's interruption signal to Capsule's `sandbox.exec`. The release step waits for `sandbox.destroy()`, with an independent cleanup timeout. Effect surfaces a failed release in the exit cause.

At a Fetch-compatible entry point, pass the request signal to the Effect runtime.

```ts
request.signal.throwIfAborted();
const result = await Effect.runPromise(runSandbox(capsule, { image: "node:22" }, ["echo", "hello"]), { signal: request.signal });
```

Effect reports a client disconnect as an interrupted fiber. Docker may still be running the command when its local client stops. The release step removes the request-owned sandbox before the fiber settles. This example uses local Docker and trusted commands.

## Run the example

Use Node 24, a running Docker daemon, a cached `node:22` image, and Capsule packages built from a revision with Docker exec cancellation. From the Capsule checkout root, build and pack the two packages into a fresh consumer directory.

```sh
pnpm build
consumer="$(mktemp -d)"
pnpm --filter @capsule-sdk/core pack --pack-destination "$consumer"
pnpm --filter @capsule-sdk/docker pack --pack-destination "$consumer"
cp examples/effect-docker/run-sandbox.ts examples/effect-docker/smoke.ts "$consumer"
cd "$consumer"
npm init -y
npm pkg set type=module
npm install effect@4.1.7 ./capsule-sdk-core-*.tgz ./capsule-sdk-docker-*.tgz
node smoke.ts
```

The smoke test checks a normal command and an interrupted command. It waits for the interrupted command to start inside the container, aborts the request, and verifies that Docker has removed both sandboxes by the time their effects finish.

[Effect v4 resource management](https://effect.website/docs/v4/resource-management/introduction)
