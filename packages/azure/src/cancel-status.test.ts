import { Capsule, type JobStatusResult } from "@capsule-sdk/core";
import { expect, test } from "vitest";
import { azureContainerApps } from "./index.js";

const executionId = "/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.App/jobs/smoke/executions/exec-1";
const cases = [
  { armStatus: "Canceled", expected: "cancelled" },
  { armStatus: "Cancelled", expected: "cancelled" },
  { armStatus: "Running", expected: "running" }
] satisfies Array<{ armStatus: string; expected: JobStatusResult["status"] }>;

test.each(cases)("reports ARM job status $armStatus as $expected", async ({ armStatus, expected }) => {
  const capsule = new Capsule({
    adapter: azureContainerApps({
      accessToken: "azure-token",
      subscriptionId: "sub-1",
      resourceGroupName: "rg-1",
      fetch: async () => Response.json({ id: executionId, name: "exec-1", properties: { status: armStatus } })
    })
  });

  const result = await capsule.job.status({ id: executionId });

  expect(result.status).toBe(expected);
});
