// One child per trusted host. The client never supplies paths or commands.
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { createHandProvider, local } from "../../packages/ai/dist/fleet.js";

const provider = local({
  capacity: 2,
  async create({ sandboxId }) {
    const dir = await mkdtemp(join(tmpdir(), "capsule-hand-"));
    return { id: sandboxId, destroy: () => rm(dir, { recursive: true, force: true }) };
  }
});
const hands = createHandProvider({ provider, size: "default", nanoUsdPerHour: 0 });

async function handle(request) {
  switch (request?.op) {
    case "start":
      return hands.start(request.size);
    case "stop":
      await hands.stop(request.id);
      return null;
    case "list":
      return hands.list();
    default:
      throw new Error("Unsupported operation");
  }
}

try {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    try {
      const value = await handle(JSON.parse(line));
      console.log(JSON.stringify({ ok: true, value }));
    } catch (e) {
      const error = ["unknown", "uncertain", "exhausted"].includes(e?.code) ? e.code : "unavailable";
      console.log(JSON.stringify({ ok: false, error, limit: provider.capacity }));
    }
  }
} finally {
  await hands.close();
}
