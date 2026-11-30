import { Capsule } from "@capsule-sdk/core";
import { docker } from "@capsule-sdk/docker";

const [sandboxStatePath, idempotencyKey, name, image] = process.argv.slice(2);
if (!sandboxStatePath || !idempotencyKey || !name || !image) {
  throw new Error("Provide a state file, idempotency key, sandbox name and immutable image digest.");
}
const capsule = new Capsule({ adapter: docker({ pull: "never" }), sandboxStatePath });
try {
  const sandbox = await capsule.sandbox.create({ idempotencyKey, name, image });
  console.log(JSON.stringify(sandbox.handle));
} catch (error) {
  console.error(JSON.stringify({ code: error.code, message: error.message }));
  process.exitCode = 1;
}
