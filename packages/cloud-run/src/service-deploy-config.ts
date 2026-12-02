import type { DeployServiceSpec } from "@capsule-sdk/core";
import type { CloudRunSecretReference, CloudRunServiceProviderOptions } from "./cloud-run-adapter.js";

export const cloudRunEnvName = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const cloudRunSecretName = /^(?:projects\/[A-Za-z0-9_.:-]+\/secrets\/)?[A-Za-z0-9_-]{1,255}$/;
export const cloudRunSecretVersion = /^(?:[1-9][0-9]*|[A-Za-z][A-Za-z0-9_-]{0,62})$/;

const component = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const registryLabel = "[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?";
const registry = `${registryLabel}(?:\\.${registryLabel})*(?::[0-9]+)?`;
const imageReference = `^(?:${registry}/)?${component}(?:/${component})*(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$`;
// Cloud Run injects these names and reserves the X_GOOGLE_ prefix.
const configEnvName = "^(?!(?:PORT|K_SERVICE|K_REVISION|K_CONFIGURATION)$|X_GOOGLE_)[A-Za-z_][A-Za-z0-9_]*$";

export type CloudRunServiceDeployConfig = {
  name: string;
  image: string;
  port?: number;
  env?: Record<string, string>;
  secretEnv?: CloudRunServiceProviderOptions["secretEnv"];
};

export const cloudRunServiceDeployConfigSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Cloud Run service deployment config",
  type: "object",
  additionalProperties: false,
  required: ["name", "image"],
  properties: {
    name: { type: "string", pattern: "^[a-z](?:[a-z0-9-]{0,47}[a-z0-9])?$", description: "Cloud Run service ID." },
    image: { type: "string", maxLength: 512, pattern: imageReference, description: "Container image reference with an optional tag or SHA-256 digest." },
    port: { type: "integer", minimum: 1, maximum: 65535, description: "HTTP container port. Omission leaves the provider default." },
    env: {
      type: "object",
      propertyNames: { pattern: configEnvName },
      additionalProperties: { type: "string" },
      description: "Revision environment variables."
    },
    secretEnv: {
      type: "object",
      propertyNames: { pattern: configEnvName },
      description: "Secret Manager references. A variable name cannot appear in both env and secretEnv.",
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        required: ["secret", "version"],
        properties: {
          secret: { type: "string", pattern: cloudRunSecretName.source },
          version: { type: "string", pattern: cloudRunSecretVersion.source }
        }
      }
    }
  } satisfies Record<keyof CloudRunServiceDeployConfig, object>
} as const;

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object") throw new Error(`${field} must be an object.`);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error(`${field} must be an object.`);
  return value as Record<string, unknown>;
}

function matches(value: unknown, pattern: string, maxLength = Number.POSITIVE_INFINITY): value is string {
  return typeof value === "string" && value.length <= maxLength && new RegExp(pattern).test(value);
}

export function parseCloudRunServiceDeployConfig(value: unknown): DeployServiceSpec {
  const fields = cloudRunServiceDeployConfigSchema.properties;
  const config = record(value, "Cloud Run deploy config");
  if (Object.keys(config).some((key) => !Object.hasOwn(fields, key))) throw new Error("Cloud Run deploy config contains an unsupported field.");
  const { name, image, port, env, secretEnv } = config;
  if (!matches(name, fields.name.pattern)) throw new Error("name must be a valid Cloud Run service ID.");
  if (!matches(image, fields.image.pattern, fields.image.maxLength)) throw new Error("image must be a supported container image reference.");
  if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < fields.port.minimum || port > fields.port.maximum)) {
    throw new Error("port must be an integer between 1 and 65535.");
  }
  const plain = env === undefined ? undefined : Object.entries(record(env, "env"));
  const plainNames = new Set(plain?.map(([key]) => key));
  const variables = plain?.map(([key, entry]): [string, string] => {
    if (!matches(key, fields.env.propertyNames.pattern) || typeof entry !== "string") throw new Error("env must map valid variable names to strings.");
    return [key, entry];
  });
  const secretFields = fields.secretEnv.additionalProperties.properties;
  const references = secretEnv === undefined ? undefined : Object.entries(record(secretEnv, "secretEnv"));
  const secrets = references?.map(([key, entry]): [string, CloudRunSecretReference] => {
    if (!matches(key, fields.secretEnv.propertyNames.pattern)) throw new Error("secretEnv variable names must be valid and unreserved.");
    if (plainNames.has(key)) throw new Error("A variable name cannot appear in both env and secretEnv.");
    const ref = record(entry, "secretEnv reference");
    if (
      Object.keys(ref).some((field) => !Object.hasOwn(secretFields, field)) ||
      !matches(ref.secret, secretFields.secret.pattern) ||
      !matches(ref.version, secretFields.version.pattern)
    ) {
      throw new Error("A secretEnv reference requires a Secret Manager identifier and an explicit version number or alias.");
    }
    return [key, { secret: ref.secret, version: ref.version }];
  });
  return {
    name,
    image,
    ...(port === undefined ? {} : { ports: [{ port, protocol: "http" }] }),
    ...(variables === undefined ? {} : { env: Object.fromEntries(variables) }),
    ...(secrets === undefined ? {} : { providerOptions: { secretEnv: Object.fromEntries(secrets) } })
  };
}
