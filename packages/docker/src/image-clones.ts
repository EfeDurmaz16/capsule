import { randomUUID } from "node:crypto";
import { Capsule, type Sandbox } from "@capsule-sdk/core";
import { docker, type DockerAdapterOptions } from "./docker-adapter.js";
import { runDocker } from "./docker-cli.js";
import { parseDockerSandboxConfig } from "./sandbox-config.js";
import { dockerWorkerPool } from "./worker-lease.js";

export interface DockerCloneBatch {
  image: string;
  engineId: string;
  sandboxStatePath: string;
  owner: { job: string };
  count: number;
  concurrency: number;
}

/** Clone a trusted local image into fresh writable layers. Each callback owns its clone until it settles. */
export async function withDockerImageClones<T>(
  input: DockerCloneBatch,
  use: (box: Sandbox, index: number) => Promise<T>,
  host: DockerAdapterOptions = {}
): Promise<{ value: T; readyMs: number }[]> {
  const { count, concurrency, image, engineId, sandboxStatePath } = input;
  const owner = { job: input.owner.job };
  if (!Number.isInteger(count) || count < 1 || count > 1000 || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32)
    throw new Error("Expected 1 to 1000 clones and concurrency from 1 to 32.");
  parseDockerSandboxConfig({ image, command: ["sh"] });
  if (!/@sha256:[0-9a-f]{64}$/.test(image)) throw new Error("A digest-pinned image is required.");
  const adapter = { ...host, pull: "never" as const };
  const policy = { network: { mode: "none" as const } };
  const pool = dockerWorkerPool({ engineId, sandboxStatePath, owner, policy }, adapter);
  const capsule = new Capsule({ adapter: docker(adapter), policy, owner });
  const run = adapter.runner ?? runDocker;
  const inspect = async (args: string[]) => {
    const result = await run(args, { timeoutMs: 10000 });
    if (result.exitCode !== 0 || result.timedOut) throw new Error("Docker clone inspection failed.");
    return result.stdout.trim();
  };
  if (!engineId || (await inspect(["info", "--format", "{{.ID}}"])) !== engineId) throw new Error("Unexpected Docker engine.");
  // An image VOLUME creates anonymous storage outside the clone's writable layer.
  const base = await inspect(["image", "inspect", "--format", '{{.Id}} {{if index .Config "Volumes"}}1{{else}}0{{end}}', image]);
  if (!/^sha256:[0-9a-f]{64} 0$/.test(base)) throw new Error("Expected a local image with no volumes.");
  const imageId = base.split(" ")[0];
  const batch = randomUUID();
  const results: { value: T; readyMs: number }[] = [];
  const failures: unknown[] = [];
  let next = 0;
  async function worker() {
    while (next < count && !failures.length) {
      const index = next++;
      const key = `clone-${batch}-${index}`;
      const start = performance.now();
      try {
        const { id } = await pool.provision({
          sandbox: { image, name: key, idempotencyKey: key, timeoutMs: 30000 },
          requestedAtMs: Date.now(),
          ttlMs: 86400000
        });
        if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Missing full clone ID.");
        const state = await inspect([
          "inspect",
          "--type",
          "container",
          "--format",
          "{{.Image}} {{.State.Running}} {{.HostConfig.NetworkMode}} {{len .Mounts}}",
          id
        ]);
        if (state !== `${imageId} true none 0`) throw new Error("Unexpected Docker clone configuration.");
        const box = await capsule.sandbox.attach({ id });
        if (!failures.length) {
          const readyMs = performance.now() - start;
          results[index] = { value: await use(box, index), readyMs };
        }
      } catch (error) {
        failures.push(error);
      } finally {
        try {
          await pool.release(key);
        } catch (cause) {
          failures.push(new Error(`Could not confirm cleanup. Retry worker release with key ${key}.`, { cause }));
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, worker));
  if (failures.length) throw new AggregateError(failures, "Docker clone batch failed. Inspect errors for cleanup status.");
  return results;
}
