import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDocker } from "@capsule-sdk/docker";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { expect, test } from "vitest";
import { destroyDocker, dockerBackend, preflightDocker } from "./docker.js";

const image = process.env.PI_DOCKER_IMAGE;
const key = () => randomBytes(32).toString("hex");

test("rejects mutable references and unsafe keys before Docker runs", async () => {
  await expect(preflightDocker("node:22")).rejects.toThrow(/digest/);
  await expect(dockerBackend({ image: "node:22", key: "../escape", sandboxStatePath: tmpdir() })).rejects.toThrow(/key/);
  await expect(dockerBackend({ image: "node:22", key: key(), sandboxStatePath: "local" })).rejects.toThrow(/absolute/);
});

test("cleanup without a claim cannot provision a workspace or ignore a missing known ID", async () => {
  const options = { image: "node:22", key: key(), sandboxStatePath: join(tmpdir(), key()) };
  await destroyDocker(options);
  await expect(destroyDocker({ ...options, existingId: key() })).rejects.toMatchObject({ outcome: "unknown", retrySafe: false });
  expect(existsSync(options.sandboxStatePath)).toBe(false);
});

test.runIf(image)(
  "a lost daemon cannot restart itself, bypass ownership, or admit a surviving writer",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-docker-"));
    const options = { image: image!, key: key(), sandboxStatePath: join(dir, "state.sqlite") };
    const first = await dockerBackend(options).catch(async (error) => {
      await rm(dir, { recursive: true, force: true });
      throw error;
    });
    const id = first.sandboxId;
    const resume = { ...options, existingId: id };
    try {
      const result = await first.env.writeFile("proof", "retained", ctx);
      expect(result.ok).toBe(true);
      const info = await first.env.connection.info();
      expect((await runDocker(["exec", id, "/bin/sh", "-c", 'kill -9 "$1"', "kill", String(info.pid)])).exitCode).toBe(0);
      await expect.poll(async () => (await first.env.readTextFile("proof", ctx)).ok).toBe(false);
      await expect(first.env.connection.info()).rejects.toThrow(/unknown/i);
      await first.close();
      await expect(destroyDocker({ ...resume, existingId: key() })).rejects.toMatchObject({ outcome: "unknown" });
      const { file } = await preflightDocker(options.image);
      expect((await runDocker(["exec", id, "/bin/sh", "-c", 'printf garbage > "$1"', "corrupt", file])).exitCode).toBe(0);
      await expect(dockerBackend(resume)).rejects.toThrow(/pi-env|connection/i);
      expect((await runDocker(["exec", id, "rm", file])).exitCode).toBe(0);
      const second = await dockerBackend(resume);
      try {
        expect(second.env.id).toBe(first.env.id);
        expect(await second.env.readTextFile("proof", ctx)).toMatchObject({ ok: true, value: "retained" });
        expect((await runDocker(["exec", "-d", "--user", "1000:1000", id, "sleep", "120"])).exitCode).toBe(0);
        await expect(second.quiesce()).rejects.toThrow(/not idle/);
      } finally {
        await second.close();
      }
      // Even without an observed ID, an owned pending candidate is cleanable.
      await destroyDocker(options);
      expect((await runDocker(["ps", "-a", "--filter", "label=capsule.pi.key=" + options.key, "--format", "{{.ID}}"])).stdout.trim()).toBe("");
      await expect(dockerBackend(resume)).rejects.toMatchObject({ outcome: "unknown", retrySafe: false });
    } finally {
      await first.destroy();
      await rm(dir, { recursive: true, force: true });
    }
  },
  120_000
);
