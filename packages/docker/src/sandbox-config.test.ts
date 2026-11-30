import { describe, expect, it } from "vitest";
import { parseDockerSandboxConfig, type DockerSandboxConfig } from "./index.js";

describe("Docker sandbox configuration", () => {
  it("preserves Docker reference syntax and literal arguments", () => {
    const input = {
      image: `local.registry:5000/dev/my_app@sha256:${"a".repeat(64)}`,
      command: ["printf", "%s", "", "$COST"]
    } satisfies DockerSandboxConfig;
    expect(parseDockerSandboxConfig(input)).toEqual(input);
    expect(parseDockerSandboxConfig({ ...input, image: `sha256:${"1".repeat(64)}` }).image).toEqual(`sha256:${"1".repeat(64)}`);
    expect(() => parseDockerSandboxConfig({ ...input, command: new Array<string>(1) })).toThrow("without NUL");
  });
});
