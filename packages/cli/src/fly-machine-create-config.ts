import type { CreateMachineSpec } from "@capsule-sdk/core";

type FlyMachineCreateConfig = Required<Pick<CreateMachineSpec, "name" | "image">>;

const nonblank = { type: "string", pattern: "^(?=[^\\u0000]*[^\\s\\u0000])[^\\u0000]*(?![\\s\\S])" } as const;

export const flyMachineCreateConfigSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Fly machine create config",
  type: "object",
  additionalProperties: false,
  required: ["name", "image"],
  properties: {
    name: { ...nonblank, description: "Fly Machine name." },
    image: { ...nonblank, description: "Container image reference." }
  }
} as const;

export function parseFlyMachineCreateConfig(value: unknown): FlyMachineCreateConfig {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Fly machine create config must be an object.");
  }
  if (Object.keys(value).some((key) => !Object.hasOwn(flyMachineCreateConfigSchema.properties, key))) {
    throw new Error("Fly machine create config contains an unsupported field.");
  }
  const { name, image } = value as Record<string, unknown>;
  const pattern = new RegExp(nonblank.pattern);
  if (typeof name !== "string" || !pattern.test(name) || typeof image !== "string" || !pattern.test(image)) {
    throw new Error("name and image must be nonempty strings without NUL characters.");
  }
  return { name, image };
}
