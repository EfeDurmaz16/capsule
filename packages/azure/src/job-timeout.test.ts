import { Capsule } from "@capsule-sdk/core";
import { expect, test } from "vitest";
import { azureContainerApps } from "./index.js";

test.each([
  { timeoutMs: 1501, replicaTimeout: 2 },
  { timeoutMs: 1, replicaTimeout: 1 }
])("rounds a $timeoutMs ms timeout up to $replicaTimeout s in the ARM job body", async ({ timeoutMs, replicaTimeout }) => {
  const scope = "/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.App";
  const jobPath = `${scope}/jobs/timeout-check`;
  const submittedBodies: unknown[] = [];
  const fetchMock: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === jobPath && init?.method === "GET") {
      return Response.json({ error: { message: "job not found" } }, { status: 404 });
    }
    if (path === jobPath && init?.method === "PUT" && typeof init.body === "string") {
      submittedBodies.push(JSON.parse(init.body));
      return Response.json({ id: jobPath, properties: { provisioningState: "Succeeded" } }, { status: 201 });
    }
    if (path === `${jobPath}/start` && init?.method === "POST") {
      return Response.json({ id: `${jobPath}/executions/exec-1`, properties: { runningStatus: "Running" } });
    }
    throw new Error(`Unexpected ARM request: ${init?.method} ${path}`);
  };
  const capsule = new Capsule({
    adapter: azureContainerApps({
      accessToken: "azure-token",
      subscriptionId: "sub-1",
      resourceGroupName: "rg-1",
      location: "eastus",
      environmentId: `${scope}/managedEnvironments/test-env`,
      fetch: fetchMock
    })
  });

  await capsule.job.run({ name: "timeout-check", image: "node:22", timeoutMs });

  expect(submittedBodies).toMatchObject([{ properties: { configuration: { triggerType: "Manual", replicaTimeout } } }]);
});
