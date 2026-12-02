const component = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const registryLabel = "[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?";
const registry = `${registryLabel}(?:\\.${registryLabel})*(?::[0-9]+)?`;
const imageReference = `^(?:${registry}/)?${component}(?:/${component})*(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$`;
const argument = { type: "string", pattern: "^[^\\u0000]*$" } as const;

export interface DockerSandboxConfig {
  image: string;
  command: [string, ...string[]];
}

export const dockerSandboxConfigSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Docker one-shot sandbox config",
  type: "object",
  additionalProperties: false,
  required: ["image", "command"],
  properties: {
    image: { type: "string", maxLength: 512, pattern: imageReference, description: "Container image reference with an optional tag or SHA-256 digest." },
    command: {
      type: "array",
      minItems: 1,
      prefixItems: [{ ...argument, minLength: 1 }],
      items: argument,
      description: "The executable and its literal arguments. The CLI does not add a shell."
    }
  } satisfies Record<keyof DockerSandboxConfig, object>
} as const;

export function parseDockerSandboxConfig(value: unknown): DockerSandboxConfig {
  if (value === null || typeof value !== "object") throw new Error("Docker sandbox config must be an object.");
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error("Docker sandbox config must be an object.");
  const config = value as Record<string, unknown>;
  const fields = dockerSandboxConfigSchema.properties;
  if (Object.keys(config).some((key) => !Object.hasOwn(fields, key))) throw new Error("Docker sandbox config contains an unsupported field.");
  const { image, command } = config;
  if (typeof image !== "string" || image.length > fields.image.maxLength || !new RegExp(fields.image.pattern).test(image)) {
    throw new Error("image must be a supported Docker image reference.");
  }
  if (!Array.isArray(command) || command.length < fields.command.minItems) throw new Error("command must contain an executable and any arguments.");
  const pattern = new RegExp(fields.command.items.pattern);
  const [executable, ...args] = Array.from(command, (item: unknown) => {
    if (typeof item !== "string" || !pattern.test(item)) throw new Error("command arguments must be strings without NUL characters.");
    return item;
  });
  if (!executable) throw new Error("command executable must be nonempty.");
  return { image, command: [executable, ...args] };
}
