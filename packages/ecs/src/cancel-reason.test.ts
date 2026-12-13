import { DescribeTasksCommand, type DescribeTasksCommandOutput } from "@aws-sdk/client-ecs";
import { Capsule } from "@capsule-sdk/core";
import { expect, it } from "vitest";
import { ecs } from "./index.js";

it.each([
  { stoppedReason: "Task Stopped By User", status: "cancelled" },
  { stoppedReason: "Essential container in task exited", status: "succeeded" }
])("reports $status for a zero exit with reason '$stoppedReason' and no stop code", async ({ stoppedReason, status }) => {
  const taskArn = "arn:task/123";
  const capsule = new Capsule({
    adapter: ecs({
      cluster: "cluster-a",
      taskDefinition: "task-def:1",
      containerName: "main",
      client: {
        send: async (command): Promise<DescribeTasksCommandOutput> => {
          expect(command).toBeInstanceOf(DescribeTasksCommand);
          return {
            $metadata: {},
            tasks: [{ taskArn, lastStatus: "STOPPED", stoppedReason, containers: [{ name: "main", exitCode: 0 }] }]
          };
        }
      }
    })
  });

  await expect(capsule.job.status({ id: taskArn })).resolves.toMatchObject({ status });
});
