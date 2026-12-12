#!/usr/bin/env node
import { cleanupWorkspace, workspaceStatus } from "./index.js";
import { preflightDocker } from "./docker.js";

const help = `capsule-pi doctor IMAGE@sha256:DIGEST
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
