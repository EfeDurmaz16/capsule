import { Capsule } from "@capsule-sdk/core";
import { expect, it } from "vitest";
import { vercel } from "./index.js";

it.each([
  { readyState: "CANCELED", expectedStatus: "failed" },
  { readyState: "READY", expectedStatus: "ready" }
])("maps a $readyState Vercel edge deployment to $expectedStatus and preserves its ID", async ({ readyState, expectedStatus }) => {
  const id = "dpl_123";
  const capsule = new Capsule({
    adapter: vercel({ token: "vercel-token", fetch: async () => Response.json({ id, readyState }) })
  });

  await expect(capsule.edge.status({ id })).resolves.toMatchObject({
    id,
    status: expectedStatus
  });
});
