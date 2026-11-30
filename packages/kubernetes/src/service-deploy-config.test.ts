import { describe, expect, it } from "vitest";
import { parseKubernetesServiceDeployConfig, type KubernetesServiceDeployConfig } from "./index.js";

const input = {
  name: "a".repeat(63),
  image: `example.registry/demo/api@sha256:${"a".repeat(64)}`,
  visibility: "internal",
  ports: [1, 65535]
} satisfies KubernetesServiceDeployConfig;

describe("Kubernetes strict service deploy configuration", () => {
  it("maps every boundary port to one service-wide visibility", () => {
    expect(parseKubernetesServiceDeployConfig(input)).toEqual({
      name: input.name,
      image: input.image,
      ports: [
        { port: 1, protocol: "tcp", public: false },
        { port: 65535, protocol: "tcp", public: false }
      ]
    });
    expect(parseKubernetesServiceDeployConfig({ ...input, visibility: "external" }).ports?.every((port) => port.public)).toBe(true);
  });

  it.each([
    { ports: [65536] },
    { ports: [] },
    { ports: [8080, 8080] },
    { visibility: undefined },
    { visibility: "public" },
    { scale: { min: 1, max: 2 } },
    { name: "1-not-an-rfc1035-label" },
    { image: "https://registry.example/api" }
  ])("rejects unsupported Kubernetes Service config %j", (fields) => {
    expect(() => parseKubernetesServiceDeployConfig({ ...input, ...fields })).toThrow();
  });

  it("rejects a sparse SDK input as well as an invalid JSON-shaped input", () => {
    expect(() => parseKubernetesServiceDeployConfig({ ...input, ports: new Array<number>(1) })).toThrow("integers");
    expect(() => parseKubernetesServiceDeployConfig({ ...input, name: "a".repeat(64) })).toThrow("Kubernetes Service name");
  });
});
