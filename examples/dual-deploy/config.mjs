import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as cloudRun from "./cloud-run.mjs";
import * as ecs from "./ecs.mjs";

export function loadConfig(file) {
  const source = readFileSync(file);
  const config = JSON.parse(source);
  const binding = new Map([
    ["cloud-run", cloudRun],
    ["ecs", ecs]
  ]).get(config.provider);
  if (!binding || !/^.+@sha256:[a-f0-9]{64}$/.test(config.image)) throw new Error("Expected a supported provider and an immutable container image digest.");
  return { config, binding, digest: createHash("sha256").update(source).digest("hex") };
}
