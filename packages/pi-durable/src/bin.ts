#!/usr/bin/env node
import { cleanupWorkspace, workspaceStatus } from "./index.js";
import { preflightDocker } from "./docker.js";

import { preflightCloud } from "./cloud.js";
import { preflightDaytona } from "./daytona.js";

const help = `capsule-pi doctor IMAGE@sha256:DIGEST
capsule-pi doctor e2b TEMPLATE_ID
capsule-pi doctor daytona IMAGE@sha256:DIGEST
capsule-pi status STATE_DIR SCOPE CONVERSATION
capsule-pi cleanup STATE_DIR SCOPE CONVERSATION MIN_IDLE_MS

Use a private absolute state directory. Cleanup removes pending and retired
resources and destroys the active sandbox if idle for at least MIN_IDLE_MS.
A live writer blocks both operations. Status reports persisted metadata only.`;

async function run([command, stateDir, scope, conversationId, idle, ...extra]: string[]) {
  if (!command || command === "--help") return console.log(help);
  if (command === "doctor" && stateDir && scope === undefined) {
    const { hash } = await preflightDocker(stateDir);
    return console.log(JSON.stringify({ localImage: true, daemonSha256: hash }));
  }
  if (command === "doctor" && scope && conversationId === undefined) {
    if (stateDir === "e2b") preflightCloud(scope);
    else if (stateDir === "daytona") {
      preflightDaytona(scope);
      if (!process.env.DAYTONA_API_KEY?.trim()) throw new Error(help);
    } else throw new Error(help);
    return console.log(JSON.stringify({ provider: stateDir, localConfiguration: true, liveCheck: false }));
  }
  if (!stateDir || !scope || !conversationId || extra.length) throw new Error(help);
  const identity = { stateDir, scope, conversationId };
  if (command === "status" && idle === undefined) return console.log(JSON.stringify(workspaceStatus(identity)));
  if (command === "cleanup" && idle && /^\d+$/.test(idle)) {
    const active = await cleanupWorkspace(identity, Number(idle));
    return console.log(JSON.stringify({ active }));
  }
  throw new Error(help);
}
run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(
    error instanceof Error && error.message === help ? help : "Workspace operation failed. Check the image, lease and provider ownership before retrying."
  );
  process.exitCode = 1;
});
