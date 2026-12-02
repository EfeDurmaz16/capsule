import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseConfig, PreviewStateError, runPreview } from "./state.mjs";

async function liveProviders(config) {
  const { createNeonResource } = await import("./neon.mjs");
  const { createServiceResource } = await import("./service.mjs");
  return { neon: createNeonResource(config), service: createServiceResource(config) };
}

export async function main(argv, createProviders = liveProviders) {
  const [action, configPath, statePath, ...rest] = argv;
  if (!["plan", "apply", "retain", "reap", "destroy"].includes(action) || !configPath || !statePath || rest.length) {
    console.error("Usage: node run.mjs plan|apply|retain|reap|destroy CONFIG.json STATE.sqlite");
    process.exitCode = 2;
    return;
  }
  try {
    const config = parseConfig(JSON.parse(await readFile(configPath, "utf8")));
    const providers = action === "plan" || action === "retain" ? undefined : await createProviders(config);
    const result = await runPreview(action, config, statePath, providers);
    console.log(JSON.stringify(result));
  } catch (error) {
    // Provider errors can contain request bodies with credentials. Only report local state errors verbatim.
    console.error(
      error instanceof PreviewStateError
        ? error.message
        : `Preview ${action} failed. Check the plan, provider permissions, and operations before retrying with this state.`
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main(process.argv.slice(2));
