import type { DeployServiceSpec } from "@capsule-sdk/core";

const component = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const registryLabel = "[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?";
const registry = `${registryLabel}(?:\\.${registryLabel})*(?::[0-9]+)?`;
const imageReference = `^(?:${registry}/)?${component}(?:/${component})*(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$`;

const ingressVisibility = ["internal", "external"] as const;
const ingressTransport = ["http", "tcp"] as const;

export type AzureServiceDeployConfig = {
  name: string;
  image: string;
  ingress?: { port: number; visibility: (typeof ingressVisibility)[number]; transport?: (typeof ingressTransport)[number] };
};

export const azureServiceDeployConfigSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Azure Container Apps service deployment config",
  type: "object",
  additionalProperties: false,
  required: ["name", "image"],
  properties: {
    name: { type: "string", pattern: "^(?!.*--)[a-z][a-z0-9-]{0,30}[a-z0-9]$", description: "Azure Container App resource name." },
    image: { type: "string", maxLength: 512, pattern: imageReference, description: "Container image reference with an optional tag or SHA-256 digest." },
    ingress: {
      type: "object",
      additionalProperties: false,
      required: ["port", "visibility"],
      description: "Optional Container Apps ingress. Omit to leave ingress unconfigured by this deploy request.",
      properties: {
        port: { type: "integer", minimum: 1, maximum: 65535, description: "Ingress target port inside the container." },
        visibility: {
          enum: ingressVisibility,
          description: "Internal means within the Container Apps environment. External reaches beyond that environment, subject to its network configuration."
        },
        transport: {
          enum: ingressTransport,
          default: "http",
          description: "Protocol from ingress to the container. TCP requires a compatible Container Apps environment."
        }
      }
    }
  } satisfies Record<keyof AzureServiceDeployConfig, object>
} as const;

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object") throw new Error(`${field} must be an object.`);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error(`${field} must be an object.`);
  return value as Record<string, unknown>;
}

export function parseAzureServiceDeployConfig(value: unknown): DeployServiceSpec {
  const fields = azureServiceDeployConfigSchema.properties;
  const config = record(value, "Azure deploy config");
  if (Object.keys(config).some((key) => !Object.hasOwn(fields, key))) throw new Error("Azure deploy config contains an unsupported field.");
  const { name, image, ingress } = config;
  if (typeof name !== "string" || !new RegExp(fields.name.pattern).test(name)) throw new Error("name must be a valid Azure Container App name.");
  if (typeof image !== "string" || image.length > fields.image.maxLength || !new RegExp(fields.image.pattern).test(image)) {
    throw new Error("image must be a supported container image reference.");
  }
  if (ingress === undefined) return { name, image };
  const ingressFields = fields.ingress.properties;
  const target = record(ingress, "ingress");
  if (Object.keys(target).some((key) => !Object.hasOwn(ingressFields, key))) throw new Error("ingress contains an unsupported field.");
  const { port, visibility, transport = ingressFields.transport.default } = target;
  if (typeof port !== "number" || !Number.isInteger(port) || port < ingressFields.port.minimum || port > ingressFields.port.maximum) {
    throw new Error("ingress.port must be an integer between 1 and 65535.");
  }
  const selectedVisibility = ingressFields.visibility.enum.find((option) => option === visibility);
  if (selectedVisibility === undefined) throw new Error("ingress.visibility must be internal or external.");
  const protocol = ingressFields.transport.enum.find((option) => option === transport);
  if (protocol === undefined) throw new Error("ingress.transport must be http or tcp.");
  return { name, image, ports: [{ port, public: selectedVisibility === "external", protocol }] };
}
