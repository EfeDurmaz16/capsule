import { DescribeServicesCommand, DescribeTaskDefinitionCommand, ECSClient } from "@aws-sdk/client-ecs";
import { Capsule } from "@capsule-sdk/core";
import { ecs } from "@capsule-sdk/ecs";

const ownerTag = "capsule_deploy_owner";

export function makeTarget(config, endpoint) {
  const { region, cluster, taskDefinition, containerName, subnets, image } = config;
  const client = new ECSClient({
    region,
    endpoint,
    maxAttempts: 1,
    credentials: { accessKeyId: "CAPSULEFIXTURE", secretAccessKey: "local-fixture-only" }
  });
  const capsule = new Capsule({ adapter: ecs({ region, cluster, taskDefinition, containerName, subnets, client }) });

  // ECS deploys a pre-registered task definition. The adapter's image argument cannot override it.
  async function verifyImage() {
    const result = await client.send(new DescribeTaskDefinitionCommand({ taskDefinition }));
    const definition = result.taskDefinition;
    const container = definition?.containerDefinitions?.find((entry) => entry.name === containerName);
    if (definition?.taskDefinitionArn !== taskDefinition || container?.image !== image) {
      throw new Error("ECS task definition or container image differs from the pinned configuration.");
    }
  }

  return {
    async create(name, owner) {
      await verifyImage();
      await capsule.service.deploy({ name, image, labels: { [ownerTag]: owner } });
    },

    async observe(name, owner) {
      const result = await client.send(new DescribeServicesCommand({ cluster, services: [name], include: ["TAGS"] }));
      if (!result.services?.length && result.failures?.length === 1 && result.failures[0].reason === "MISSING") return null;
      const service = result.services?.[0];
      if (
        result.failures?.length ||
        !service?.serviceArn ||
        service.serviceName !== name ||
        !service.tags?.some((tag) => tag.key === ownerTag && tag.value === owner)
      ) {
        throw new Error("Cannot establish ECS service ownership.");
      }
      if (service.taskDefinition !== taskDefinition) throw new Error("ECS service task definition changed.");
      await verifyImage();
      const observed = await capsule.service.status({ id: service.serviceArn });
      const primary = observed.metadata?.deployments?.find((deployment) => deployment.status === "PRIMARY");
      if (observed.id !== service.serviceArn || primary?.taskDefinition !== taskDefinition || ["failed", "deleted"].includes(observed.status)) {
        throw new Error("ECS did not observe the expected service deployment.");
      }
      const ready = observed.status === "ready" && primary.rolloutState === "COMPLETED" && primary.runningCount >= 1 && observed.metadata.desiredCount >= 1;
      return { serviceId: service.serviceArn, revision: taskDefinition, status: ready ? "ready" : "pending" };
    }
  };
}

export function makeEmulator(config) {
  const services = new Map();
  const { cluster, taskDefinition, containerName, image, region } = config;
  const account = taskDefinition.split(":")[4];
  const clusterArn = `arn:aws:ecs:${region}:${account}:cluster/${cluster}`;
  return {
    services,
    async handle(req, res) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      const send = (status, body) => {
        res.writeHead(status, { "content-type": "application/x-amz-json-1.1" });
        res.end(JSON.stringify(body));
      };
      if (req.method !== "POST" || req.url !== "/" || !req.headers.authorization?.startsWith("AWS4-HMAC-SHA256 Credential=CAPSULEFIXTURE/")) {
        return send(403, { __type: "AccessDeniedException" });
      }
      switch (req.headers["x-amz-target"]) {
        case "AmazonEC2ContainerServiceV20141113.DescribeTaskDefinition":
          if (input.taskDefinition !== taskDefinition) return send(400, { __type: "ClientException" });
          return send(200, {
            taskDefinition: {
              taskDefinitionArn: taskDefinition,
              containerDefinitions: [{ name: containerName, image }]
            }
          });
        case "AmazonEC2ContainerServiceV20141113.CreateService": {
          if (
            input.taskDefinition !== taskDefinition ||
            input.cluster !== cluster ||
            !input.serviceName ||
            input.desiredCount !== 1 ||
            !input.tags?.some((tag) => tag.key === ownerTag && tag.value)
          ) {
            return send(400, { __type: "InvalidParameterException" });
          }
          if (services.has(input.serviceName)) return send(400, { __type: "ServiceNotIdempotentException" });
          const service = {
            serviceName: input.serviceName,
            clusterArn,
            taskDefinition,
            tags: input.tags,
            serviceArn: `arn:aws:ecs:${region}:${account}:service/${cluster}/${input.serviceName}`,
            status: "ACTIVE",
            desiredCount: 1,
            runningCount: 1,
            pendingCount: 0,
            deployments: [{ id: "ecs-svc/1", status: "PRIMARY", rolloutState: "COMPLETED", taskDefinition, desiredCount: 1, runningCount: 1, pendingCount: 0 }]
          };
          services.set(input.serviceName, service);
          return send(200, { service });
        }
        case "AmazonEC2ContainerServiceV20141113.DescribeServices": {
          if (input.cluster !== cluster || input.services?.length !== 1) return send(400, { __type: "InvalidParameterException" });
          const id = input.services[0];
          const service = services.get(id) ?? [...services.values()].find((entry) => entry.serviceArn === id);
          if (!service) return send(200, { services: [], failures: [{ arn: id, reason: "MISSING" }] });
          const { tags, ...attributes } = service;
          return send(200, { services: [input.include?.includes("TAGS") ? service : attributes], failures: [] });
        }
        default:
          return send(400, { __type: "UnsupportedOperationException" });
      }
    }
  };
}
