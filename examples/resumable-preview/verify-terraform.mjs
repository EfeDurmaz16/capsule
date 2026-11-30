// Pipe only `terraform output -json preview_health` into this read-only probe.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyPreviewHealth } from "./health.mjs";

export async function verifyTerraformHealth(input, dependencies) {
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.length;
    if (size > 4096) throw new Error("The preview_health output exceeds 4 KiB.");
    chunks.push(chunk);
  }
  let output;
  try {
    output = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Expected JSON from terraform output -json preview_health.");
  }
  return verifyPreviewHealth({ url: output?.service_url, revision: output?.service_revision, branchId: output?.branch_id }, dependencies);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(await verifyTerraformHealth(process.stdin)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
