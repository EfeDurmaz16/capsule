const argument = { type: "string", pattern: "^[^\\u0000]*$" } as const;

export interface E2BSandboxConfig {
  template: string;
  command: [string, ...string[]];
  timeoutMs?: number;
}

export const e2bSandboxConfigSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "E2B one-shot sandbox config",
  type: "object",
  additionalProperties: false,
  required: ["template", "command"],
  properties: {
    template: { type: "string", pattern: "^[^\\s\\u0000]+(?![\\s\\S])", description: "E2B template ID or alias." },
    command: {
      type: "array",
      minItems: 1,
      prefixItems: [{ ...argument, minLength: 1 }],
      items: argument,
      description: "Executable and literal arguments."
    },
    // The SDK rounds milliseconds up to seconds before sending the signed 32-bit timeout field.
    timeoutMs: {
      type: "integer",
      minimum: 1,
      maximum: 2_147_483_647_000,
      description: "E2B sandbox lifetime in milliseconds, rounded up to seconds."
    }
  } satisfies Record<keyof E2BSandboxConfig, object>
} as const;

export function parseE2BSandboxConfig(value: unknown): E2BSandboxConfig {
  if (value === null || typeof value !== "object") throw new Error("E2B sandbox config must be an object.");
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error("E2B sandbox config must be an object.");
  const config = value as Record<string, unknown>;
  const fields = e2bSandboxConfigSchema.properties;
  if (Object.keys(config).some((key) => !Object.hasOwn(fields, key))) throw new Error("E2B sandbox config contains an unsupported field.");
  const { template, command, timeoutMs } = config;
  if (typeof template !== "string" || !new RegExp(fields.template.pattern).test(template)) {
    throw new Error("template must be a nonempty E2B template ID or alias without whitespace.");
  }
  if (!Array.isArray(command) || command.length < fields.command.minItems) throw new Error("command must contain an executable and any arguments.");
  const pattern = new RegExp(fields.command.items.pattern);
  const [executable, ...args] = Array.from(command, (item: unknown) => {
    if (typeof item !== "string" || !pattern.test(item)) throw new Error("command arguments must be strings without NUL characters.");
    return item;
  });
  if (!executable) throw new Error("command executable must be nonempty.");
  if (timeoutMs === undefined) return { template, command: [executable, ...args] };
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < fields.timeoutMs.minimum || timeoutMs > fields.timeoutMs.maximum) {
    throw new Error("timeoutMs must be a positive integer within the E2B protocol range.");
  }
  return { template, command: [executable, ...args], timeoutMs };
}
