import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "@capsule-sdk/core";
import { runDocker } from "./docker-cli.js";
import { parseDockerSandboxConfig } from "./sandbox-config.js";

export interface DockerWorkerBuild {
  /** Trusted base image, including its immutable registry digest. */
  base: string;
  platform: "linux/amd64" | "linux/arm64";
  /** One operator-approved, self-contained Linux executable. Never pass tenant data. */
  worker: Uint8Array;
  /** Lowercase hex from the approved worker release. */
  workerSha256: string;
}

const repository = "capsule-local-worker";
const digestPattern = /^sha256:[a-f0-9]{64}$/;

/** Build once on the target Engine, then use the returned image with pull: "never". */
export async function prebuildDockerWorker(input: DockerWorkerBuild, runner: typeof runDocker = runDocker): Promise<string> {
  const { base, platform, workerSha256 } = input;
  parseDockerSandboxConfig({ image: base, command: ["sh"] });
  if (!base.includes("@sha256:")) throw new Error("Prebuild requires a digest-pinned base image.");
  if (platform !== "linux/amd64" && platform !== "linux/arm64") throw new Error("Unsupported worker platform.");
  // Snapshot the bytes before any await so the caller cannot change the artifact after verification.
  if (!(input.worker instanceof Uint8Array)) throw new Error("Expected worker executable bytes.");
  const worker = Buffer.from(input.worker);
  if (!worker.length || sha256(worker) !== workerSha256) throw new Error("Worker executable failed SHA-256 verification.");
  const tag = repository + ":" + sha256(JSON.stringify([1, base, platform, workerSha256]));
  const root = await mkdtemp(join(tmpdir(), "capsule-prebuild-"));
  try {
    // Never send the caller's working directory, credentials, or a live sandbox as build context.
    const context = join(root, "context");
    const metadata = join(root, "metadata.json");
    await mkdir(context);
    const executable = join(context, "worker");
    await writeFile(executable, worker);
    await utimes(executable, 0, 0);
    await writeFile(
      join(context, "Dockerfile"),
      ["FROM " + base, "COPY --chmod=0555 worker /usr/local/bin/capsule-worker", "LABEL sh.capsule.worker.sha256=" + workerSha256, ""].join("\n")
    );
    const build = await runner(
      [
        "buildx",
        "build",
        "--load",
        "--quiet",
        "--platform",
        platform,
        "--network",
        "none",
        "--provenance=false",
        "--build-arg",
        "SOURCE_DATE_EPOCH=0",
        "--metadata-file",
        metadata,
        "--tag",
        tag,
        context
      ],
      { timeoutMs: 300_000 }
    );
    if (build.exitCode !== 0 || build.timedOut) throw new Error("Docker worker prebuild failed. Check BuildKit and the pinned base image.");
    const result: unknown = JSON.parse(await readFile(metadata, "utf8"));
    const digest = result && typeof result === "object" && "containerimage.digest" in result && result["containerimage.digest"];
    if (typeof digest !== "string" || !digestPattern.test(digest)) throw new Error("Missing BuildKit manifest digest.");
    // The config digest and mutable local tag are not registry manifest identities.
    const image = repository + "@" + digest;
    const format = '[{{json .RepoDigests}},{{json .Os}},{{json .Architecture}},{{json (index .Config.Labels "sh.capsule.worker.sha256")}}]';
    const inspected = await runner(["image", "inspect", "--format", format, image], { timeoutMs: 10_000 });
    if (inspected.exitCode !== 0 || inspected.timedOut) throw new Error("Prebuilt digest is unavailable locally. Use the containerd image store.");
    const actual: unknown = JSON.parse(inspected.stdout);
    if (
      !Array.isArray(actual) ||
      !Array.isArray(actual[0]) ||
      !actual[0].includes(image) ||
      actual[1] !== "linux" ||
      actual[2] !== platform.slice(6) ||
      actual[3] !== workerSha256
    ) {
      throw new Error("Prebuilt worker image identity mismatch.");
    }
    return image;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
