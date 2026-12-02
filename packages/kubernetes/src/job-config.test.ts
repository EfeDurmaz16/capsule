import { describe, expect, it } from "vitest";
import { parseKubernetesJobConfig, type KubernetesJobConfig } from "./index.js";

describe("Kubernetes Job file config", () => {
  const image = "node:22";
  it("retains omitted defaults and permits supported inputs at their bounds", () => {
    expect(parseKubernetesJobConfig({ image })).toEqual({ image });
    const input = {
      image,
      name: "1".repeat(63),
      command: ["echo", "", "$(HOSTNAME)", "$$(HOSTNAME)"],
      timeoutMs: 9_223_372_036_000
    } satisfies KubernetesJobConfig;
    expect(parseKubernetesJobConfig(input)).toEqual(input);
  });

  it.each([
    { image: undefined },
    { image: "--privileged" },
    { name: "Bad Name" },
    { command: [] },
    { command: [""] },
    { command: ["node", String.fromCharCode(0)] },
    { timeoutMs: 0 },
    { backoffLimit: 3 }
  ])("rejects unsupported Job config %j", (fields) => {
    expect(() => parseKubernetesJobConfig({ image, ...fields })).toThrow();
  });

  it("rejects sparse argv and fractional timeouts", () => {
    expect(() => parseKubernetesJobConfig({ image, command: new Array<string>(1) })).toThrow("without NUL");
    expect(() => parseKubernetesJobConfig({ image, timeoutMs: 1.5 })).toThrow("must be an integer");
    expect(() => parseKubernetesJobConfig({ image, timeoutMs: 9_223_372_036_001 })).toThrow("9223372036000");
  });
});
