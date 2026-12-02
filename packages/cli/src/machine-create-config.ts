import type { CreateMachineSpec } from "@capsule-sdk/core";

type MachineCreateConfig = Required<Pick<CreateMachineSpec, "name" | "image">> & Pick<CreateMachineSpec, "size">;

const nonblank = { type: "string", pattern: "^(?=[^\\u0000]*[^\\s\\u0000])[^\\u0000]*(?![\\s\\S])" } as const;
const pattern = new RegExp(nonblank.pattern);

export function machineCreateConfigProfile(adapter: string) {
  const ec2 = adapter === "ec2";
  const title = `${ec2 ? "EC2" : "Fly"} machine create config`;
  const properties = {
    name: { ...nonblank, description: ec2 ? "EC2 instance name." : "Fly Machine name." },
    image: { ...nonblank, description: ec2 ? "EC2 AMI ID." : "Container image reference." },
    ...(ec2 && { size: { ...nonblank, description: "EC2 instance type." } })
  };
  const required = Object.keys(properties);
  return {
    schema: { $schema: "https://json-schema.org/draft/2020-12/schema", title, type: "object", additionalProperties: false, required, properties },
    parse(value: unknown): MachineCreateConfig {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${title} must be an object.`);
      }
      if (Object.keys(value).some((key) => !Object.hasOwn(properties, key))) {
        throw new Error(`${title} contains an unsupported field.`);
      }
      const config = value as Record<string, unknown>;
      for (const key of required) {
        const field = config[key];
        if (typeof field !== "string" || !pattern.test(field)) {
          throw new Error(`${key} must be a nonempty string without NUL characters.`);
        }
      }
      const { name, image, size } = config as MachineCreateConfig;
      return ec2 ? { name, image, size } : { name, image };
    }
  };
}
