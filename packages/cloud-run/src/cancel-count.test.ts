import { Capsule } from "@capsule-sdk/core";
import { expect, it } from "vitest";
import { cloudRun, type CloudRunExecution } from "./index.js";

it.each([
  { reconciling: false, status: "cancelled" },
  { reconciling: true, status: "running" }
])("reports $status for cancelled tasks with reconciling=$reconciling", async ({ reconciling, status }) => {
  const execution: CloudRunExecution = {
    name: "projects/proj/locations/us-central1/jobs/capsule-job/executions/execution-1",
    runningCount: 0,
    cancelledCount: 1,
    reconciling
  };
  const capsule = new Capsule({
    adapter: cloudRun({
      projectId: "proj",
      location: "us-central1",
      accessToken: "fixture",
      fetch: async () => Response.json(execution)
    })
  });

  await expect(capsule.job.status({ id: execution.name })).resolves.toMatchObject({
    id: execution.name,
    status
  });
});
