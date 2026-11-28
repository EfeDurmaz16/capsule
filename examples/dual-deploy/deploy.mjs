import { Capsule } from "@capsule-sdk/core";
import { loadConfig } from "./config.mjs";

async function deploy(file, statePath, address) {
  const { config, binding } = loadConfig(file);
  const endpoint = new URL(address);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || endpoint.href !== endpoint.origin + "/") {
    throw new Error("Expected a local emulator address such as http://127.0.0.1:8080");
  }
  const capsule = new Capsule({ adapter: binding.makeAdapter(config, endpoint.origin), deploymentStatePath: statePath });
  const deployment = await capsule.service.deploy({ name: "api", image: config.image, idempotencyKey: "deploy-api-v1" });
  return { serviceId: deployment.id, revision: deployment.metadata.revision, status: deployment.status };
}

try {
  if (process.argv.length !== 5) throw new Error("Usage: node deploy.mjs CONFIG STATE ENDPOINT");
  console.log(JSON.stringify(await deploy(...process.argv.slice(2))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
