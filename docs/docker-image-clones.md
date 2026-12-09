# Clone a prepared Docker image

Use this for a batch of trusted jobs with the same tools and input baked into an immutable image. Each callback gets a new writable container layer. Docker shares the read-only image layers. The image must be local to the selected engine, include a shell, support the adapter's default command, and declare no volumes. Keep credentials and tenant data out of it.

```ts
import { withDockerImageClones } from "@capsule-sdk/docker";

const results = await withDockerImageClones(
  {
    image: process.env.TRUSTED_IMAGE_DIGEST!,
    engineId: process.env.TRUSTED_ENGINE_ID!,
    sandboxStatePath: "./workers.sqlite",
    owner: { job: "suite-17" },
    count: 20,
    concurrency: 2
  },
  async (box, index) => {
    const run = await box.exec({ command: ["sh", "test.sh", String(index)], timeoutMs: 30000 });
    if (run.exitCode !== 0) throw new Error("Test failed");
    return run.stdout;
  }
);
```

Use a repository reference ending in `@sha256:<64 lowercase hex characters>`. Pin the trusted engine and image independently. The helper checks image identity, running state, disabled networking and absence of mounts before the callback. Keep the Docker context fixed. Ordinary Docker containers share a kernel and require a trusted host. Cloning does not capture a running process, RAM, or changes made in a previous container.

The limit of 1 to 32 covers the entire lifecycle per call, including cleanup. A batch admits 1 to 1000 clones. Results follow input order. Each `readyMs` starts when a slot opens and includes provisioning, identity checks and attach. Queue time, initial base inspection, callback time and release are excluded.

The first failure stops new work. Already running callbacks settle before the helper rejects with an `AggregateError`. Bound your callback and await all work before returning. Each call uses fresh keys. Repeating the whole batch can repeat external effects. To investigate an unconfirmed release, inspect `error.errors` and retry `dockerWorkerPool(...).release(key)` on the original engine with the same owner and SQLite file. Retain that file. A 24 hour lease records expiry for reconciliation. Docker does not automatically delete containers on expiry or process death. Use the owner label to audit a crashed batch.

## Local proof

Run from the repository root with a locally cached BusyBox image. The test never pulls from a registry.

```sh
CAPSULE_CLONE_IMAGE="$(docker image inspect busybox:1.37.0 --format '{{index .RepoDigests 0}}')" \
CAPSULE_CLONE_LOCAL=1 CAPSULE_CLONE_COUNT=20 pnpm exec vitest run packages/docker/src/image-clones.test.ts
```

The test writes a different answer at the same path in every clone, checks the result, records Docker's reported writable bytes, injects a callback failure in a second batch and checks that no containers remain for the job. Writable bytes exclude shared layers and do not measure physical host disk consumption.

One local OrbStack run on a shared development host completed all 20 BusyBox callbacks with two slots. Nearest-rank ready time was 4,830 ms at p50 and 7,803 ms at p95. Docker reported 4,096 writable bytes per clone after its tiny file write. A separate failing batch left no containers for the job. This run includes repeated Docker CLI startup and durable lease checks under load. It establishes a baseline for this fixture only.
