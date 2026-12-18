import { Capsule } from "@capsule-sdk/core";
import { expect, it } from "vitest";
import { neon } from "./index.js";

it.each([
  { operationStatus: "cancelled", branchStatus: "ready", pendingOperationIds: [] },
  { operationStatus: "cancelling", branchStatus: "creating", pendingOperationIds: ["op_cancel"] }
])("reports a ready branch with a $operationStatus operation as $branchStatus", async ({ operationStatus, branchStatus, pendingOperationIds }) => {
  const capsule = new Capsule({
    adapter: neon({
      apiKey: "fake",
      fetch: async () =>
        Response.json(
          {
            branch: { id: "br_cancel", name: "cancel-test", current_state: "ready" },
            operations: [{ id: "op_cancel", status: operationStatus }]
          },
          { status: 201 }
        )
    }),
    receipts: true
  });

  const branch = await capsule.database.branch.create({ project: "p_test", name: "cancel-test" });

  expect(branch.status).toBe(branchStatus);
  expect(branch.receipt?.resource?.status).toBe(branchStatus);
  expect(branch.receipt?.metadata).toMatchObject({ operationIds: ["op_cancel"] });
  expect(branch.receipt?.metadata?.pendingOperationIds ?? []).toEqual(pendingOperationIds);
});
