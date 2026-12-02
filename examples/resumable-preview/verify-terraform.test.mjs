import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { verifyTerraformHealth } from "./verify-terraform.mjs";

const url = "https://preview-123.us-central1.run.app";
const revision = "preview-00003-abc";
const branchId = "br-test";
const output = {
  service_url: url,
  service_revision: `projects/test/locations/us-central1/services/preview/revisions/${revision}`,
  branch_id: branchId
};

const input = (value) => Readable.from([Buffer.from(JSON.stringify(value))]);

test("verifies the Terraform revision and SQL branch from the authenticated service response", async () => {
  const observed = { database: "ok", revision, branchId };
  const dependencies = {
    getIdToken: async (audience) => {
      assert.equal(audience, url);
      return "fixture-token";
    },
    fetch: async (destination, options) => {
      assert.equal(destination.href, url + "/healthz");
      assert.equal(options.method ?? "GET", "GET");
      assert.equal(options.headers.authorization, "Bearer fixture-token");
      assert.equal(options.redirect, "error");
      return Response.json(observed);
    }
  };
  assert.deepEqual(await verifyTerraformHealth(input(output), dependencies), { url, revision, branchId });
  for (const changed of [{ branch_id: "br-parent" }, { service_revision: "preview-00002-abc" }]) {
    await assert.rejects(verifyTerraformHealth(input({ ...output, ...changed }), dependencies), /branch and revision/);
  }
});

test("refuses malformed or incomplete Terraform outputs before requesting an identity token", async () => {
  let tokens = 0;
  for (const value of [{}, { ...output, branch_id: null }, { ...output, service_url: "https://example.org" }, "x".repeat(4097)]) {
    await assert.rejects(
      verifyTerraformHealth(input(value), {
        getIdToken: () => {
          tokens++;
          throw new Error("Unexpected token request");
        }
      })
    );
  }
  assert.equal(tokens, 0);
});
