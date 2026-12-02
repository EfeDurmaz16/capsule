import { isWorkloadImage, workloadImageField } from "./workload-image.js";

const argument = { type: "string", pattern: "^[^\\u0000]*$" } as const;

// The Job controller converts activeDeadlineSeconds to signed int64 nanoseconds.
export const maximumJobTimeoutMs = 9_223_372_036_000;

export interface KubernetesJobConfig {
  image: string;
  name?: string;
  command?: [string, ...string[]];
  timeoutMs?: number;
}

export const kubernetesJobConfigSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Kubernetes Job run config",
  type: "object",
  additionalProperties: false,
  required: ["image"],
  properties: {
    image: workloadImageField,
    name: {
      type: "string",
      pattern: "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$",
      description: "DNS label for the Job. Capsule generates a name when omitted."
    },
    command: {
      type: "array",
      minItems: 1,
      prefixItems: [{ ...argument, minLength: 1 }],
      items: argument,
      description: "Executable and arguments. Kubernetes expands its own variable references. Omit to use the image defaults."
    },
    timeoutMs: {
      type: "integer",
      minimum: 1,
      maximum: maximumJobTimeoutMs,
      description:
        "Job deadline in milliseconds. Capsule rounds the effective timeout up to whole seconds. The upper bound avoids Kubernetes controller duration overflow."
    }
  } satisfies Record<keyof KubernetesJobConfig, object>
} as const;

export function parseKubernetesJobConfig(value: unknown): KubernetesJobConfig {
  if (value === null || typeof value !== "object") throw new Error("Kubernetes Job config must be an object.");
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error("Kubernetes Job config must be an object.");
  const config = value as Record<string, unknown>;
  const fields = kubernetesJobConfigSchema.properties;
  if (Object.keys(config).some((key) => !Object.hasOwn(fields, key))) throw new Error("Kubernetes Job config contains an unsupported field.");

  const { image, name, command, timeoutMs } = config;
  if (!isWorkloadImage(image)) throw new Error("image must be a supported container image reference.");
  const result: KubernetesJobConfig = { image };
  if (name !== undefined) {
    if (typeof name !== "string" || !new RegExp(fields.name.pattern).test(name)) throw new Error("name must be a valid Kubernetes Job label.");
    result.name = name;
  }
  if (command !== undefined) {
    if (!Array.isArray(command) || command.length < fields.command.minItems) throw new Error("command must contain an executable and any arguments.");
    const pattern = new RegExp(fields.command.items.pattern);
    const [executable, ...args] = Array.from(command, (item: unknown) => {
      if (typeof item !== "string" || !pattern.test(item)) throw new Error("command arguments must be strings without NUL characters.");
      return item;
    });
    if (!executable) throw new Error("command executable must be nonempty.");
    result.command = [executable, ...args];
  }
  if (timeoutMs !== undefined) {
    const { minimum, maximum } = fields.timeoutMs;
    if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < minimum || timeoutMs > maximum) {
      throw new Error(`timeoutMs must be an integer between ${minimum} and ${maximum}.`);
    }
    result.timeoutMs = timeoutMs;
  }
  return result;
}
