import { createServer } from "node:http";
import { Capsule } from "@capsule-sdk/core";
import { loadConfig, localEmulatorOrigin } from "./config.mjs";

export function createDeployBackend(deploy) {
  return createServer(async (request, response) => {
    request.resume();
    function reply(status, body) {
      if (!response.destroyed) response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    }

    if (request.method !== "POST" || request.url !== "/deploy") return reply(404, { error: "Use POST /deploy." });
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(key)) return reply(400, { error: "Provide a valid Idempotency-Key." });

    try {
      // The backend owns the deploy. Disconnecting only prevents delivery of this response.
      const deployment = await deploy(key);
      reply(200, { serviceId: deployment.id, revision: deployment.metadata?.revision, status: deployment.status });
    } catch {
      reply(502, { error: "Deployment could not be confirmed. Retry with the same Idempotency-Key." });
    }
  });
}

if (import.meta.main) {
  const [file, statePath, address, port = "8081"] = process.argv.slice(2);
  if (!file || !statePath || !address) throw new Error("Usage: node deploy-backend.mjs CONFIG STATE ENDPOINT [PORT]");
  const { config, binding } = loadConfig(file);
  const capsule = new Capsule({ adapter: binding.makeAdapter(config, localEmulatorOrigin(address)), deploymentStatePath: statePath });
  const server = createDeployBackend((idempotencyKey) => capsule.service.deploy({ name: "api", image: config.image, idempotencyKey }));
  server.listen(Number(port), "127.0.0.1", () => console.log(`http://127.0.0.1:${server.address().port}`));
}
