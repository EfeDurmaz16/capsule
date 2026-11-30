import type { DeployServiceSpec } from "@capsule-sdk/core";

import { isWorkloadImage, workloadImageField } from "./workload-image.js";

const visibilities = ["internal", "external"] as const;

export interface KubernetesServiceDeployConfig {
  name: string;
  image: string;
  visibility: (typeof visibilities)[number];
  ports: readonly number[];
}

export const kubernetesServiceDeployConfigSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Kubernetes service deployment config",
  type: "object",
  additionalProperties: false,
  required: ["name", "image", "visibility", "ports"],
  properties: {
    name: { type: "string", pattern: "^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$", description: "RFC 1035 label for both the Deployment and Service." },
    image: workloadImageField,
    visibility: {
      enum: visibilities,
      description:
        "Use internal for ClusterIP or external to request LoadBalancer. LoadBalancer normally allocates a NodePort for every port. Applies to every port."
    },
    ports: {
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: { type: "integer", minimum: 1, maximum: 65535 },
      description: "TCP ports on both the Service and the container."
    }
  } satisfies Record<keyof KubernetesServiceDeployConfig, object>
} as const;

export function parseKubernetesServiceDeployConfig(value: unknown): DeployServiceSpec {
  if (value === null || typeof value !== "object") throw new Error("Kubernetes deploy config must be an object.");
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error("Kubernetes deploy config must be an object.");
  const config = value as Record<string, unknown>;
  const fields = kubernetesServiceDeployConfigSchema.properties;
  if (Object.keys(config).some((key) => !Object.hasOwn(fields, key))) throw new Error("Kubernetes deploy config contains an unsupported field.");
  const { name, image, visibility, ports } = config;
  if (typeof name !== "string" || !new RegExp(fields.name.pattern).test(name)) throw new Error("name must be a valid Kubernetes Service name.");
  if (!isWorkloadImage(image)) {
    throw new Error("image must be a supported container image reference.");
  }
  const selectedVisibility = fields.visibility.enum.find((option) => option === visibility);
  if (!selectedVisibility) throw new Error("visibility must be internal or external.");
  if (!Array.isArray(ports) || ports.length < fields.ports.minItems) throw new Error("ports must contain at least one TCP port.");
  const { minimum, maximum } = fields.ports.items;
  const numbers = Array.from(ports, (port: unknown) => {
    if (typeof port !== "number" || !Number.isInteger(port) || port < minimum || port > maximum) {
      throw new Error(`ports must contain only integers between ${minimum} and ${maximum}.`);
    }
    return port;
  });
  if (new Set(numbers).size !== numbers.length) throw new Error("ports must not contain duplicates.");
  return { name, image, ports: numbers.map((port) => ({ port, protocol: "tcp", public: selectedVisibility === "external" })) };
}
