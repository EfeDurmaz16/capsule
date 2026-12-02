// After terraform init, verify the module in an empty local working directory using real provider planners.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { syntheticState } from "./tests/synthetic-state.mjs";

const root = import.meta.dirname;
const scratch = mkdtempSync(join(tmpdir(), "capsule-provider-plan-"));
const state = join(scratch, "terraform.tfstate");
const cliConfig = join(scratch, "terraform.rc");
const env = {
  PATH: process.env.PATH,
  HOME: scratch,
  TMPDIR: scratch,
  TF_CLI_CONFIG_FILE: cliConfig,
  TF_IN_AUTOMATION: "1",
  CHECKPOINT_DISABLE: "1",
  GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic-google-token",
  NEON_API_KEY: "synthetic-neon-key",
  HTTP_PROXY: "http://127.0.0.1:1",
  HTTPS_PROXY: "http://127.0.0.1:1"
};

function terraform(args, status = 0) {
  const result = spawnSync("terraform", args, { cwd: scratch, env, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr || result.stdout);
  return result.stdout;
}

function plan(name, status, ...variables) {
  const output = name + ".tfplan";
  terraform(["plan", "-no-color", "-input=false", "-refresh=false", "-detailed-exitcode", "-out=" + output, ...variables], status);
  return JSON.parse(terraform(["show", "-json", output]));
}

// Terraform omits post-plan values for fields the provider will compute. Compare every known leaf.
function changedPaths(before, after, unknown, path = []) {
  if (unknown === true || (before ?? null) === (after ?? null)) return [];
  if (before && after && typeof before === "object" && typeof after === "object") {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].flatMap((key) => changedPaths(before[key], after[key], unknown?.[key], [...path, key]));
  }
  return [path.join(".")];
}

try {
  for (const file of readdirSync(root).filter((file) => file.endsWith(".tf") || file === ".terraform.lock.hcl")) {
    copyFileSync(join(root, file), join(scratch, file));
  }
  copyFileSync(join(root, "terraform.tfvars.example"), join(scratch, "terraform.tfvars"));
  writeFileSync(cliConfig, "disable_checkpoint = true\n");
  mkdirSync(join(scratch, ".terraform"));
  symlinkSync(join(resolve(root, process.env.TF_DATA_DIR ?? ".terraform"), "providers"), join(scratch, ".terraform/providers"), "dir");
  const seed = plan("create", 2);
  const fixture = JSON.stringify(syntheticState(seed));
  writeFileSync(state, fixture, { mode: 0o600 });
  const baseline = plan("baseline", 0);
  const image = seed.variables.image.value.split("@")[0] + "@sha256:" + "f".repeat(64);
  const changed = plan("image", 2, "-var=image=" + image);
  const service = "google_cloud_run_v2_service.preview";
  const noChange = { [service]: ["no-op"], "neon_branch.preview": ["no-op"], "neon_endpoint.preview": ["no-op"] };
  for (const [result, expected] of [
    [baseline, noChange],
    [changed, { ...noChange, [service]: ["update"] }]
  ]) {
    const actions = Object.fromEntries(result.resource_changes.map((entry) => [entry.address, entry.change.actions]));
    assert.deepEqual(actions, expected);
  }
  const change = changed.resource_changes.find((entry) => entry.address === service).change;
  assert.deepEqual(change.replace_paths ?? [], []);
  assert.equal(change.before.template[0].containers[0].image, baseline.variables.image.value);
  assert.deepEqual(changedPaths(change.before, change.after, change.after_unknown), ["template.0.containers.0.image"]);
  assert.equal(change.after.template[0].containers[0].image, image);
  assert.equal(readFileSync(state, "utf8"), fixture);
  console.log("Baseline: 3 no-ops. Image change: 1 in-place Cloud Run update, 2 Neon no-ops; only known changed field: template[0].containers[0].image.");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
