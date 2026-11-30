import type { DeployEdgeSpec } from "@capsule-sdk/core";

type VercelEdgeDeployConfig = Pick<DeployEdgeSpec, "name"> & {
  source: Required<Pick<NonNullable<DeployEdgeSpec["source"]>, "path">> & Pick<NonNullable<DeployEdgeSpec["source"]>, "entrypoint">;
};

const nonblank = { type: "string", pattern: "^(?=[^\\u0000]*[^\\s\\u0000])[^\\u0000]*(?![\\s\\S])" } as const;

export const vercelEdgeDeployConfigSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Vercel edge deploy config",
  type: "object",
  additionalProperties: false,
  required: ["name", "source"],
  properties: {
    name: { ...nonblank, description: "Vercel deployment name." },
    source: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { ...nonblank, description: "Local module path, resolved from the working directory." },
        entrypoint: { ...nonblank, description: "Path in the deployment. Defaults to the basename of source.path." }
      }
    }
  }
} as const;

function configObject(value: unknown, allowed: object, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  if (Object.keys(value).some((key) => !Object.hasOwn(allowed, key))) {
    throw new Error(`${label} contains an unsupported field.`);
  }
  return value as Record<string, unknown>;
}

function configString(value: unknown, label: string): string {
  if (typeof value !== "string" || !new RegExp(nonblank.pattern).test(value)) {
    throw new Error(`${label} must be a nonempty string without NUL characters.`);
  }
  return value;
}

export function parseVercelEdgeDeployConfig(value: unknown): VercelEdgeDeployConfig {
  const { properties } = vercelEdgeDeployConfigSchema;
  const config = configObject(value, properties, "Vercel edge deploy config");
  const name = configString(config.name, "name");
  const source = configObject(config.source, properties.source.properties, "source");
  const path = configString(source.path, "source.path");
  return { name, source: { path, ...(Object.hasOwn(source, "entrypoint") ? { entrypoint: configString(source.entrypoint, "source.entrypoint") } : {}) } };
}
