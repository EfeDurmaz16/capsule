import { describe, expect, it } from "vitest";
import { parseECSServiceDeployConfig, type ECSServiceDeployConfig } from "./index.js";

describe("ECS service deploy profile", () => {
  it("maps the service name and signed 32-bit count upper bound without imposing an account quota", () => {
    const input = { name: "A_-".repeat(85), desiredCount: 2_147_483_647 } satisfies ECSServiceDeployConfig;
    expect(parseECSServiceDeployConfig(input)).toEqual({ name: input.name, scale: { min: input.desiredCount } });
    expect(parseECSServiceDeployConfig({ name: input.name })).toEqual({ name: input.name });
  });

  it.each(["", "a/b", "a\n", "a".repeat(256)])("rejects non-ECS service name %j", (name) => {
    expect(() => parseECSServiceDeployConfig({ name })).toThrow("valid ECS service name");
  });
});
