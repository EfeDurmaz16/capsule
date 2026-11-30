const component = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const registryLabel = "[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?";
const registry = `${registryLabel}(?:\\.${registryLabel})*(?::[0-9]+)?`;
const imageReference = `^(?:${registry}/)?${component}(?:/${component})*(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$`;

export const workloadImageField = {
  type: "string",
  maxLength: 512,
  pattern: imageReference,
  description: "Container image reference with an optional tag or SHA-256 digest."
} as const;
export function isWorkloadImage(value: unknown): value is string {
  return typeof value === "string" && value.length <= workloadImageField.maxLength && new RegExp(workloadImageField.pattern).test(value);
}
