import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "./config.mjs";

async function deploy(file, statePath, address) {
  const { config, binding, digest } = loadConfig(file);
  const endpoint = new URL(address);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || endpoint.href !== endpoint.origin + "/") {
    throw new Error("Expected a local emulator address such as http://127.0.0.1:8080");
  }
  const target = binding.makeTarget(config, endpoint.origin);
  const db = new DatabaseSync(statePath);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL");
    db.exec("CREATE TABLE IF NOT EXISTS intent (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL, config TEXT NOT NULL, endpoint TEXT NOT NULL)");
    // Commit ownership before contacting the provider. Only the insertion winner may send Create.
    const inserted = db.prepare("INSERT INTO intent VALUES (1, ?, ?, ?) ON CONFLICT(id) DO NOTHING").run(randomUUID(), digest, endpoint.origin);
    const intent = db.prepare("SELECT * FROM intent WHERE id=1").get();
    if (intent.config !== digest || intent.endpoint !== endpoint.origin) throw new Error("Use the original config and emulator endpoint with this state.");
    const name = "api-" + intent.owner;
    if (inserted.changes === 1) await target.create(name, intent.owner);
    for (let attempt = 0; attempt < 20; attempt++) {
      const result = await target.observe(name, intent.owner);
      if (result?.status === "ready") return result;
      await delay(100);
    }
    throw new Error("Deployment is unresolved. Preserve the state and retry the same command to observe again.");
  } finally {
    db.close();
  }
}

try {
  if (process.argv.length !== 5) throw new Error("Usage: node deploy.mjs CONFIG STATE ENDPOINT");
  console.log(JSON.stringify(await deploy(...process.argv.slice(2))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
