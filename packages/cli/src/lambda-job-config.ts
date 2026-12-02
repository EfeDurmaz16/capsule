interface LambdaJobConfig {
  image: string;
  command?: [string, ...string[]];
}

const argument = { type: "string", pattern: "^[^\\u0000]*$" } as const;

export const lambdaJobConfigSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Lambda invocation config",
  type: "object",
  additionalProperties: false,
  required: ["image"],
  properties: {
    image: {
      ...argument,
      pattern: "^(?=[^\\u0000]*\\S)[^\\u0000]+$",
      description: "Capsule event payload field. It does not select or change the Lambda runtime image."
    },
    command: {
      type: "array",
      minItems: 1,
      prefixItems: [{ ...argument, minLength: 1 }],
      items: argument,
      description: "Executable and arguments sent as part of the Capsule event payload."
    }
  } satisfies Record<keyof LambdaJobConfig, object>
} as const;

export function parseLambdaJobConfig(value: unknown): LambdaJobConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Lambda invocation config must be an object.");
  const fields = lambdaJobConfigSchema.properties;
  if (Object.keys(value).some((key) => !Object.hasOwn(fields, key))) throw new Error("Lambda invocation config contains an unsupported field.");

  const { image, command } = value as Record<string, unknown>;
  if (typeof image !== "string" || !new RegExp(fields.image.pattern).test(image)) throw new Error("image must be a nonblank string without NUL characters.");
  if (command === undefined) return { image };

  const pattern = new RegExp(fields.command.items.pattern);
  if (!Array.isArray(command)) throw new Error("command must contain an executable and any arguments.");
  const [executable, ...args] = Array.from(command, (item: unknown) => {
    if (typeof item !== "string" || !pattern.test(item)) throw new Error("command arguments must be strings without NUL characters.");
    return item;
  });
  if (!executable) throw new Error("command executable must be nonempty.");
  return { image, command: [executable, ...args] };
}
