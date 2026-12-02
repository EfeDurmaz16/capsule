import type { DeployServiceSpec } from "@capsule-sdk/core";

export const defaultServiceDesiredCount = 1;

export interface ECSServiceDeployConfig {
  name: string;
  desiredCount?: number;
}

export const ecsServiceDeployConfigSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Amazon ECS service deployment config",
  type: "object",
  additionalProperties: false,
  required: ["name"],
  properties: {
    name: { type: "string", pattern: "^[A-Za-z0-9_-]{1,255}$", description: "ECS service name, unique within the cluster." },
    desiredCount: {
      type: "integer",
      minimum: 0,
      maximum: 2_147_483_647,
      default: defaultServiceDesiredCount,
      description: "Desired number of running tasks. ECS enforces cluster capacity and account quotas."
    }
  } satisfies Record<keyof ECSServiceDeployConfig, object>
} as const;

export function parseECSServiceDeployConfig(value: unknown): DeployServiceSpec {
  if (value === null || typeof value !== "object") throw new Error("ECS deploy config must be an object.");
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error("ECS deploy config must be an object.");
  const config = value as Record<string, unknown>;
  const fields = ecsServiceDeployConfigSchema.properties;
  if (Object.keys(config).some((key) => !Object.hasOwn(fields, key))) {
    throw new Error("ECS deploy config contains an unsupported field. Set the image, ports, and container settings in the task definition.");
  }
  const { name, desiredCount } = config;
  if (typeof name !== "string" || !new RegExp(fields.name.pattern).test(name)) throw new Error("name must be a valid ECS service name.");
  if (desiredCount === undefined) return { name };
  const { minimum, maximum } = fields.desiredCount;
  if (typeof desiredCount !== "number" || !Number.isInteger(desiredCount) || desiredCount < minimum || desiredCount > maximum) {
    throw new Error(`desiredCount must be an integer between ${minimum} and ${maximum}.`);
  }
  return { name, scale: { min: desiredCount } };
}
