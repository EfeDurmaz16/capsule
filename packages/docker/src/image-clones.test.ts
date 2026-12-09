import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { expect, test, onTestFinished } from "vitest";
import { withDockerImageClones } from "./image-clones.js";
import { runDocker } from "./docker-cli.js";

const image = "busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec";
const input = { engineId: "engine", sandboxStatePath: "unused", owner: { job: "test" }, count: 4, concurrency: 2, image };
test("reject mutable tags, unbounded parallelism and mismatched hosts before allocating", async () => {
  const runner = async () => ({ exitCode: 0, stdout: "other", stderr: "" });
  const use = async () => 0;
  await expect(withDockerImageClones({ ...input, image: "latest" }, use, { runner })).rejects.toThrow(/digest/);
  await expect(withDockerImageClones({ ...input, concurrency: 33 }, use, { runner })).rejects.toThrow(/concurrency/);
  await expect(withDockerImageClones(input, use, { runner })).rejects.toThrow(/engine/);
});

test.runIf(process.env.CAPSULE_CLONE_LOCAL === "1")(
  "local Docker image clones use isolated layers and drain after failure",
  async ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), "capsule-clone-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const job = randomUUID();
    const options = {
      ...input,
      count: process.env.CAPSULE_CLONE_COUNT === "20" ? 20 : 4,
      engineId: (await runDocker(["info", "--format", "{{.ID}}"])).stdout.trim(),
      image: process.env.CAPSULE_CLONE_IMAGE ?? image,
      sandboxStatePath: join(dir, "state.sqlite"),
      owner: { job }
    };
    const results = await withDockerImageClones(options, async (box, index) => {
      const out = await box.exec({ command: ["sh", "-c", `test ! -e clone && echo ${index} > clone && cat clone`] });
      expect(out.exitCode).toBe(0);
      const size = await runDocker(["inspect", "--size", "--type", "container", "--format", "{{.SizeRw}}", box.handle.id]);
      expect(size.exitCode).toBe(0);
      expect(size.stdout.trim()).toMatch(/^\d+$/);
      return { answer: out.stdout.trim(), writableBytes: Number(size.stdout.trim()) };
    });
    expect(results.map((r) => r.value.answer)).toEqual(Array.from({ length: options.count }, (_, i) => String(i)));
    process.stdout.write(JSON.stringify(results) + "\n");
    await expect(
      withDockerImageClones(options, async () => {
        throw new Error("consumer stopped");
      })
    ).rejects.toThrow(/batch failed/);
    const left = await runDocker(["ps", "-a", "--filter", `label=capsule_job=${job}`, "--quiet"]);
    expect(left.exitCode).toBe(0);
    expect(left.stdout.trim()).toBe("");
  },
  240000
);

function fakeEngine(fault?: "mount" | "remove" | "volume") {
  const active = new Map<string, { name: string; owner: string }>();
  let created = 0,
    peak = 0;
  const runner = async (args: string[]) => {
    let stdout = "";
    const id = args.at(-1)!;
    switch (args[0]) {
      case "info":
        stdout = "engine";
        break;
      case "image":
        stdout = `sha256:${"a".repeat(64)} ${fault === "volume" ? 1 : 0}`;
        break;
      case "create": {
        expect(args).toContain("never");
        expect(args).toContain("none");
        const owner = args.find((x) => x.startsWith("capsule_sandbox_owner="))!.split("=")[1];
        stdout = String(++created).padStart(64, "0");
        active.set(stdout, { owner, name: args[args.indexOf("--name") + 1] });
        peak = Math.max(peak, active.size);
        break;
      }
      case "start":
        break;
      case "ps":
        stdout = [...active].find(([, item]) => args.includes("label=capsule_sandbox_owner=" + item.owner))?.[0] ?? "";
        break;
      case "inspect": {
        const item = active.get(id)!;
        stdout = args.includes("{{.Created}}")
          ? "2026-01-01"
          : args.some((x) => x.includes("NetworkMode"))
            ? `sha256:${"a".repeat(64)} true none ${fault === "mount" ? 1 : 0}`
            : JSON.stringify([id, "/" + item.name, image, "running", "2026-01-01", item.owner]);
        break;
      }
      case "rm":
        if (fault === "remove") return { exitCode: 1, stdout: "", stderr: "refused" };
        expect(active.delete(id)).toBe(true);
        break;
      default:
        throw new Error("unexpected command");
    }
    return { exitCode: 0, stdout, stderr: "" };
  };
  return { host: { runner, checkAvailable: async () => true }, stats: () => ({ created, peak, active: active.size }) };
}

test.each(["volume", "mount", "remove", "callback", "ok"] as const)("clones enforce bounds and cleanup: %s", async (fault) => {
  const dir = mkdtempSync(join(tmpdir(), "clone-batch-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const engine = fakeEngine(fault === "callback" || fault === "ok" ? undefined : fault);
  let used = 0;
  const batch = withDockerImageClones(
    { ...input, sandboxStatePath: join(dir, "db") },
    async (_, i) => {
      used++;
      if (fault === "callback") throw new Error("failed consumer");
      return i;
    },
    engine.host
  );
  if (fault === "ok") {
    expect((await batch).map((r) => r.value)).toEqual([0, 1, 2, 3]);
    expect(engine.stats()).toEqual({ created: 4, peak: 2, active: 0 });
  } else if (fault === "volume") {
    await expect(batch).rejects.toThrow(/volumes/);
    expect(engine.stats().created).toBe(0);
  } else {
    await expect(batch).rejects.toBeInstanceOf(AggregateError);
    expect(engine.stats().created).toBe(2);
    if (fault === "mount") expect(used).toBe(0);
    if (fault === "remove")
      await expect(batch).rejects.toMatchObject({
        errors: [expect.objectContaining({ message: expect.stringContaining("release with key clone-") }), expect.any(Error)]
      });
    else expect(engine.stats().active).toBe(0);
  }
});
