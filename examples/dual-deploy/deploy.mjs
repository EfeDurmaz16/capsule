import { Capsule } from "@capsule-sdk/core";
import { loadConfig, localEmulatorOrigin } from "./config.mjs";

async function deploy(file, statePath, address) {
  const { config, binding } = loadConfig(file);
  const capsule = new Capsule({ adapter: binding.makeAdapter(config, localEmulatorOrigin(address)), deploymentStatePath: statePath });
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
