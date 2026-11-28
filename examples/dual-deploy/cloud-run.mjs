import { randomUUID } from "node:crypto";
import { cloudRun } from "@capsule-sdk/cloud-run";
import { Capsule, providerErrorStatus } from "@capsule-sdk/core";

const ownerLabel = "capsule-owner";

function collection({ projectId, location }) {
  if (!/^[a-z][a-z0-9-]+$/.test(projectId ?? "") || !/^[a-z]+-[a-z]+[0-9]+$/.test(location ?? "")) {
    throw new Error("Cloud Run requires a projectId and location.");
  }
  return `projects/${projectId}/locations/${location}/services`;
}

export function makeTarget(config, endpoint) {
  const services = collection(config);
  const capsule = new Capsule({
    adapter: cloudRun({
      projectId: config.projectId,
      location: config.location,
      baseUrl: `${endpoint}/v2`,
      accessToken: "emulator-token"
    })
  });
  return {
    async create(name, owner) {
      await capsule.service.deploy({ name, image: config.image, labels: { [ownerLabel]: owner } });
    },
    async observe(name, owner) {
      let result;
      try {
        result = await capsule.service.status({ id: name });
      } catch (error) {
        if (providerErrorStatus(error) === 404) return null;
        throw error;
      }
      const service = result.metadata.service;
      if (service.name !== `${services}/${name}` || service.labels?.[ownerLabel] !== owner) {
        throw new Error("Cloud Run service identity or owner differs from the deployment.");
      }
      if (service.template?.containers?.length !== 1 || service.template.containers[0].image !== config.image) {
        throw new Error("Cloud Run service image differs from the deployment.");
      }
      if (result.status === "failed" || result.status === "deleted") throw new Error(`Cloud Run service is ${result.status}.`);
      const revision = service.latestReadyRevision;
      const ready =
        result.status === "ready" &&
        revision &&
        revision === service.latestCreatedRevision &&
        service.trafficStatuses?.some((traffic) => traffic.revision === revision && traffic.percent === 100);
      return { serviceId: service.name, revision: revision ?? null, status: ready ? "ready" : "pending" };
    }
  };
}

// Stateful subset of Cloud Run Admin v2 used by the local deployment experiment.
export function makeEmulator(config) {
  const path = collection(config);
  const operations = `projects/${config.projectId}/locations/${config.location}/operations`;
  const services = new Map();
  return {
    services,
    async handle(req, res) {
      const url = new URL(req.url, "http://localhost");
      function send(status, value) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      }
      if (url.pathname === `/v2/${path}` && req.method === "POST") {
        const name = url.searchParams.get("serviceId");
        if (!name || !/^[a-z](?:[a-z0-9-]{0,47}[a-z0-9])?$/.test(name)) return send(400, { error: { message: "Invalid serviceId." } });
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        if (!body.template?.containers?.[0]?.image) return send(400, { error: { message: "Missing container image." } });
        if (services.has(name)) return send(409, { error: { message: "Service already exists." } });
        const revision = `${name}-00001-abc`;
        const service = {
          ...body,
          name: `${path}/${name}`,
          uid: randomUUID(),
          latestCreatedRevision: revision,
          latestReadyRevision: revision,
          trafficStatuses: [{ revision, percent: 100 }],
          terminalCondition: { type: "Ready", state: "CONDITION_SUCCEEDED" }
        };
        services.set(name, service);
        return send(200, { name: `${operations}/${service.uid}`, done: true, response: service });
      }
      if (url.pathname.startsWith(`/v2/${path}/`) && req.method === "GET") {
        const service = services.get(url.pathname.slice(`/v2/${path}/`.length));
        if (service) return send(200, service);
      }
      return send(404, { error: { code: 404, message: "Resource not found." } });
    }
  };
}
