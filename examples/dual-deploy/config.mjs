import { readFileSync } from "node:fs";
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
  return { config, binding };
}

export function localEmulatorOrigin(address) {
  const endpoint = new URL(address);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || endpoint.href !== endpoint.origin + "/") {
    throw new Error("Expected a local emulator address such as http://127.0.0.1:8080");
  }
  return endpoint.origin;
}
