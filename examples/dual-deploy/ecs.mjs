import { ecs } from "@capsule-sdk/ecs";

const ownerTag = "capsule_deploy_owner";

export function makeAdapter(config, endpoint) {
  const { region, cluster, taskDefinition, containerName, subnets } = config;
  return ecs({
    region,
    cluster,
    taskDefinition,
    containerName,
    subnets,
    clientOptions: { endpoint, maxAttempts: 1, credentials: { accessKeyId: "CAPSULEFIXTURE", secretAccessKey: "local-fixture-only" } }
  });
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
