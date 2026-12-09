# Prebuild a Docker worker

Use this when every fresh sandbox needs the same trusted Linux executable. Build once per platform and Engine. Save the returned manifest reference with the worker request. Each job still gets a fresh container and workspace.

Run the [standalone TypeScript tool](../examples/sandbox-docker/src/prebuild-cli.ts) from the repository root. Set `WORKER_SHA256` to the expected lowercase SHA-256 hash from the approved worker release. The tool writes just the local image reference to stdout.

```sh
pnpm --filter @capsule-sdk/docker... run build
image=$(pnpm exec tsx examples/sandbox-docker/src/prebuild-cli.ts \
  node@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 \
  linux/arm64 ./dist/worker "$WORKER_SHA256") || exit 1
export WORKER_IMAGE="$image"
```

Use that reference with the regular Docker SDK on the same Engine. The builder stays outside the installed adapter.

```ts
import { dockerWorkerPool } from "@capsule-sdk/docker";

const image = process.env.WORKER_IMAGE;
if (!image) throw new Error("Missing worker image");
const pool = dockerWorkerPool({ engineId, sandboxStatePath }, { pull: "never" });
const request = {
  sandbox: { name: "worker-42", image, idempotencyKey: "worker-42" },
  requestedAtMs: Date.now(),
  ttlMs: 600_000
};
// Persist request before provisioning. Keep the same request on retry.
const lease = await pool.provision(request);
```

Attach by `lease.id` and run `/usr/local/bin/capsule-worker` when ready. Supply credentials and job inputs separately at runtime. Call `pool.release(request.sandbox.idempotencyKey)` when finished and keep reconciling durable requests after a controller restart.

## Requirements and trust

- Use a trusted local Docker Engine with the containerd image store and Buildx. It must retain the built image by manifest digest. Base resolution can contact the registry. No push is performed.
- Choose a reviewed base pinned by digest with a shell, a compatible entrypoint, and the dependencies your executable needs. Use `linux/amd64` or `linux/arm64`. Verify the release hash independently. Never pass tenant material as worker bytes. Operators control the base and the worker.
- The temporary build context contains only the executable and a generated Dockerfile. The build fixes timestamps, sets mode 0555, and uses no network for build steps. It verifies the local manifest reference, platform and SHA-256 label against the request. This assumes a trusted builder. Recheck the output digest after changing BuildKit versions.
- The Engine keeps a local image tag derived from the inputs. Record the digest before deployment and retain the image while referenced. On another host, build there and verify the result before use. Engines without a local digest mapping fail closed.

## Measure locally

From the repository root, run:

```sh
pnpm --filter @capsule-sdk/docker... run build
docker pull node@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694
pnpm exec tsx examples/sandbox-docker/src/prebuild-smoke.ts
```

The [example](../examples/sandbox-docker/src/prebuild-smoke.ts) builds twice and requires an identical manifest. It alternates four pairs of fresh, network-disabled workers on one Engine with the images already present. Both paths run the same tiny Node fixture and check its bytes. The upload path copies it on each start. The prebuilt path reads it from the image. Cleanup verifies container absence. If a run fails, preserve the reported SQLite directory for recovery.

Compare provision and attach, staging, execution and total time separately. The first build is reported independently. The fixture measures local CLI overhead. It does not simulate installing a full agent or downloading a cold image.
