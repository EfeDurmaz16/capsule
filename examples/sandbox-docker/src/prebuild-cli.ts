import { readFile } from "node:fs/promises";
import { prebuildDockerWorker } from "./prebuild.js";

const [base, platform, file, workerSha256, ...extra] = process.argv.slice(2);
if (!base || (platform !== "linux/arm64" && platform !== "linux/amd64") || !file || !workerSha256 || extra.length) {
  throw new Error("Usage: prebuild-cli <base@sha256:digest> <linux/arm64|linux/amd64> <executable> <approved SHA-256 hex>");
}

const image = await prebuildDockerWorker({ base, platform, worker: await readFile(file), workerSha256 });
console.log(image);
