import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export class PreviewStateError extends Error {}

const keys = ["neonProject", "neonParent", "neonDatabase", "neonRole", "gcpProject", "location", "image", "serviceAccount"];

// Only persist identifiers needed to reproduce the deployment. Credentials stay in the environment.
export function parseConfig(input) {
  if (!input || typeof input !== "object" || Object.keys(input).some((key) => !keys.includes(key) && key !== "gcpProjectNumber"))
    throw new PreviewStateError("Unknown preview config field.");
  const config = {};
  for (const key of keys) {
    const value = input[key];
    if (typeof value !== "string" || !value.length || value.length > 512) throw new PreviewStateError(`Invalid preview config field: ${key}.`);
    config[key] = value;
  }
  for (const key of ["neonProject", "neonParent", "gcpProject", "location"]) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(config[key])) throw new PreviewStateError(`Expected a provider ID for ${key}.`);
  }
  for (const key of ["neonDatabase", "neonRole"]) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(config[key])) throw new PreviewStateError(`Expected a database identifier for ${key}.`);
  }
  if (!/^[a-z0-9.-]+\/[a-zA-Z0-9._/-]+@sha256:[a-f0-9]{64}$/.test(config.image)) throw new PreviewStateError("Pin the preview image to a registry digest.");
  if (!/^[a-z0-9-]+@[a-z0-9.-]+\.gserviceaccount\.com$/.test(config.serviceAccount)) throw new PreviewStateError("Expected a Google service account email.");
  if (input.gcpProjectNumber !== undefined) {
    if (typeof input.gcpProjectNumber !== "string" || !/^[0-9]+$/.test(input.gcpProjectNumber)) throw new PreviewStateError("Invalid Google project number.");
    config.gcpProjectNumber = input.gcpProjectNumber;
  }
  return config;
}

function initialResources() {
  return { neon: { phase: "new", id: null }, service: { phase: "new", id: null } };
}

function readState(db, config) {
  const record = db.prepare("SELECT config, owner, resources FROM preview WHERE singleton=1").get();
  if (!record) return null;
  if (record.config !== JSON.stringify(config))
    throw new PreviewStateError("Config differs from the recorded preview. Use the original config and state path.");
  return { owner: record.owner, resources: JSON.parse(record.resources) };
}

function assertOwner(kind, resource, expectedId) {
  if (!resource?.owned || typeof resource.id !== "string" || !resource.id || (expectedId !== null && resource.id !== expectedId)) {
    throw new PreviewStateError(`${kind}: resource ownership or immutable ID differs. No mutation performed.`);
  }
}

export async function runPreview(action, input, filename, providers, { now = Date.now } = {}) {
  if (!["plan", "apply", "retain", "reap", "destroy"].includes(action)) throw new PreviewStateError("Expected plan, apply, retain, reap, or destroy.");
  const config = parseConfig(input);
  if (!filename || filename === ":memory:") throw new PreviewStateError("Expected a durable SQLite state path.");
  const path = existsSync(filename) ? realpathSync(filename) : join(realpathSync(dirname(resolve(filename))), basename(filename));
  if (action === "plan") {
    let state;
    if (existsSync(path)) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        state = readState(db, config);
      } finally {
        db.close();
      }
    }
    const resources = state?.resources ?? initialResources();
    const next = { new: "create", creating: "reconcile-create", ready: "verify", deleting: "finish-destroy", deleted: "none" };
    return {
      status: "planned",
      targets: config,
      owner: state?.owner ?? null,
      resources,
      operations: Object.entries(resources).map(([resource, { phase }]) => ({ resource, action: next[phase] }))
    };
  }

  // Hold a separate SQLite writer lock while each intent independently commits in the state DB.
  // Process exit releases SQLite's OS lock. Never remove or replace the lock DB during a run.
  const lock = new DatabaseSync(path + ".lock");
  let db;
  try {
    lock.exec("BEGIN IMMEDIATE");
    if (action !== "apply" && !existsSync(path)) throw new PreviewStateError("Missing preview state. Cannot establish resource ownership.");
    db = new DatabaseSync(path);
    db.exec(
      "PRAGMA synchronous=EXTRA; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS preview(singleton INTEGER PRIMARY KEY CHECK(singleton=1), config TEXT NOT NULL, owner TEXT NOT NULL, resources TEXT NOT NULL)"
    );
    let state = readState(db, config);
    if (!state) {
      if (action !== "apply") throw new PreviewStateError("Missing preview ownership record.");
      state = { owner: randomUUID(), resources: initialResources() };
      db.prepare("INSERT INTO preview VALUES(1,?,?,?)").run(JSON.stringify(config), state.owner, JSON.stringify(state.resources));
    }
    db.exec("COMMIT");
    const { owner, resources } = state;
    const name = `capsule-${owner}`;
    function save(kind, phase, id) {
      resources[kind] = { phase, id };
      db.prepare("UPDATE preview SET resources=? WHERE singleton=1").run(JSON.stringify(resources));
    }
    const report = (status) => ({ status, owner, resources });

    db.exec("CREATE TABLE IF NOT EXISTS debug_retention(singleton INTEGER PRIMARY KEY CHECK(singleton=1), expires_ms INTEGER NOT NULL)");
    const expiresAt = db.prepare("SELECT expires_ms FROM debug_retention WHERE singleton=1").get()?.expires_ms;
    const timestamp = now();
    if (action === "retain") {
      if (Object.values(resources).some(({ phase }) => phase === "deleted" || phase === "deleting"))
        throw new PreviewStateError("Cannot retain a preview after teardown starts.");
      if (expiresAt !== undefined && timestamp >= expiresAt) throw new PreviewStateError("Debug retention expired. Run reap.");
      const deadline = expiresAt ?? timestamp + 60 * 60 * 1000;
      db.prepare("INSERT OR IGNORE INTO debug_retention VALUES(1,?)").run(deadline);
      return { ...report("retained"), expiresAt: deadline };
    }
    if (action === "apply" && expiresAt !== undefined && timestamp >= expiresAt)
      throw new PreviewStateError("Debug retention expired. Run reap.");
    if (action === "reap" && expiresAt === undefined) return report("no-retention");
    if (action === "reap" && timestamp < expiresAt) return { ...report("retained"), expiresAt };
    if (action === "destroy" || action === "reap") {
      for (const kind of ["service", "neon"]) {
        const { phase, id } = resources[kind];
        if (phase === "deleted") continue;
        if (phase === "new") {
          save(kind, "deleted", null);
          continue;
        }
        const driver = providers[kind];
        const existing = await driver.find(name, owner);
        if (!existing && phase === "creating") throw new PreviewStateError(`${kind}: unresolved create; retry reconciliation before claiming cleanup.`);
        if (existing) assertOwner(kind, existing, id);
        // A renamed Neon branch may be absent from a name search. Check the persisted ID before reporting cleanup.
        const deleteId = id ?? existing?.id;
        if (deleteId) {
          save(kind, "deleting", deleteId);
          await driver.remove(name, deleteId, owner);
          if (await driver.find(name, owner)) throw new PreviewStateError(`${kind}: deletion not yet confirmed. Repeat destroy.`);
        }
        save(kind, "deleted", id ?? existing?.id ?? null);
      }
      return { ...report("destroyed"), remainingOwnedResources: 0 };
    }

    for (const kind of ["neon", "service"]) {
      const { phase, id } = resources[kind];
      if (phase === "deleted" || phase === "deleting")
        throw new PreviewStateError("Teardown has started. Finish destroy and use a fresh state path for another preview.");
      const driver = providers[kind];
      let existing = await driver.find(name, owner);
      if (phase === "new") {
        if (existing) throw new PreviewStateError(`${kind}: name is occupied before create. Refusing to adopt.`);
        // Obtaining a DB credential has no create effect. Keep it out of the journal.
        const uri = kind === "service" ? await providers.neon.connectionUri(resources.neon.id) : undefined;
        save(kind, "creating", null);
        existing = await driver.create(name, owner, uri);
      } else if (!existing) {
        throw new PreviewStateError(`${kind}: recorded ${phase} resource not visible. Repeat apply to reconcile; no create was retried.`);
      }
      assertOwner(kind, existing, id);
      if (phase !== "ready") save(kind, "ready", existing.id);
    }
    // An existing state may predate revision verification. Pin it only after a successful probe.
    db.exec("CREATE TABLE IF NOT EXISTS verified_preview(singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision TEXT NOT NULL)");
    const verified = db.prepare("SELECT revision FROM verified_preview WHERE singleton=1").get();
    const health = await providers.service.check(name, resources.service.id, owner, resources.neon.id);
    if (typeof health?.revision !== "string" || !health.revision) throw new PreviewStateError("Missing verified Cloud Run revision.");
    if (verified && verified.revision !== health.revision)
      throw new PreviewStateError("The serving revision differs from the verified preview. Inspect the Cloud Run service before retrying.");
    if (!verified) db.prepare("INSERT INTO verified_preview VALUES(1,?)").run(health.revision);
    return { ...report(verified ? "unchanged" : "applied"), health };
  } finally {
    try {
      db?.close();
    } finally {
      lock.close();
    }
  }
}
