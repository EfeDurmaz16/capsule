import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { Capsule } from "@capsule-sdk/core";
import { docker } from "@capsule-sdk/docker";

const [action, intentFile, name, image] = process.argv.slice(2);
const host = process.env.DOCKER_HOST;
if (!intentFile || !host || process.env.DOCKER_CONTEXT || (action !== "create" && action !== "resume")) {
  throw new Error("Set DOCKER_HOST, unset DOCKER_CONTEXT, then use create <intent.json> <name> <image> or resume <intent.json>.");
}

if (action === "create") {
  if (!name || !image) throw new Error("Create requires a sandbox name and a local image.");
  const job = `resume_${randomUUID().replaceAll("-", "")}`;
  // The recovery identifier must survive before the provider receives any request.
  await writeFile(intentFile, JSON.stringify({ host, job }), { flag: "wx", flush: true, mode: 0o600 });
  const capsule = new Capsule({ adapter: docker({ pull: "never" }), owner: { job } });
  const sandbox = await capsule.sandbox.create({ name, image });
  console.log(JSON.stringify({ status: "created", id: sandbox.handle.id }));
} else {
  const { job, host: originalHost } = JSON.parse(await readFile(intentFile, "utf8"));
  if (!/^resume_[0-9a-f]{32}$/.test(job) || originalHost !== host) throw new Error("Use the original intent and trusted Docker endpoint.");
  const capsule = new Capsule({ adapter: docker() });
  const result = await reconnect(capsule, job);
  console.log(JSON.stringify(result));
  if (result.status === "unresolved") process.exitCode = 1;
}

async function reconnect(capsule, job) {
  const { kept } = await capsule.gc.scan({ liveness: () => "unknown" });
  const candidates = kept
    .map(({ resource }) => resource)
    .filter((resource) => resource.provider === "docker" && resource.kind === "sandbox" && resource.job === job);
  if (candidates.length !== 1) {
    return { status: "unresolved", reason: candidates.length === 0 ? "not_observed" : "multiple_matches" };
  }
  const [candidate] = candidates;
  if (candidate.status !== "running") return { status: "unresolved", reason: "not_running" };
  try {
    const sandbox = await capsule.sandbox.attach({ id: candidate.id });
    return { status: "recovered", id: sandbox.handle.id };
  } catch {
    return { status: "unresolved", reason: "attach_failed" };
  }
}
