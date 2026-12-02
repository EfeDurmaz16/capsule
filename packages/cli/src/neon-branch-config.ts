import type { CreateDatabaseBranchSpec } from "@capsule-sdk/core";

type NeonBranchCreateConfig = Pick<CreateDatabaseBranchSpec, "project" | "name" | "parent">;

const nonblank = { type: "string", pattern: "^(?=[^\\u0000]*[^\\s\\u0000])[^\\u0000]*(?![\\s\\S])" } as const;

export const neonBranchCreateConfigSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Neon branch create config",
  type: "object",
  additionalProperties: false,
  required: ["project", "name"],
  properties: {
    project: { ...nonblank, description: "Neon project ID." },
    name: { ...nonblank, maxLength: 256, description: "New branch name." },
    parent: { ...nonblank, description: "Parent branch ID. Omit to use the project's default branch." }
  } satisfies Record<keyof NeonBranchCreateConfig, object>
} as const;

export function parseNeonBranchCreateConfig(value: unknown): NeonBranchCreateConfig {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Neon branch create config must be an object.");
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error("Neon branch create config must be an object.");
  }
  const config = value as Record<string, unknown>;
  const { properties } = neonBranchCreateConfigSchema;
  if (Object.keys(config).some((key) => !Object.hasOwn(properties, key))) {
    throw new Error("Neon branch create config contains an unsupported field.");
  }
  const { project, name, parent } = config;
  const pattern = new RegExp(nonblank.pattern);
  if (typeof project !== "string" || !pattern.test(project)) {
    throw new Error("project must be a nonempty Neon project ID.");
  }
  if (typeof name !== "string" || !pattern.test(name) || Array.from(name).length > properties.name.maxLength) {
    throw new Error(`name must be a nonempty Neon branch name of at most ${properties.name.maxLength} characters.`);
  }
  if (!Object.hasOwn(config, "parent")) return { project, name };
  if (typeof parent !== "string" || !pattern.test(parent)) {
    throw new Error("parent must be a nonempty Neon parent branch ID.");
  }
  return { project, name, parent };
}
