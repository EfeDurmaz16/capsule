#!/usr/bin/env bash
# After pnpm build, exercise the actual npm artifacts outside the workspace.
set -euo pipefail
: "${PI_DOCKER_IMAGE:?Set PI_DOCKER_IMAGE to a local digest-pinned Node image}"
root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/packages" "$scratch/app"
for package in core docker pi-durable; do
  pnpm --dir "$root/packages/$package" pack --pack-destination "$scratch/packages" --json > "$scratch/$package.json" || {
    cat "$scratch/$package.json"
    exit 1
  }
done
(cd "$scratch/packages" && wc -c ./*.tgz)
chord=$(node -p 'require(process.argv[1]).dependencies["@earendil-works/chord"]' "$root/packages/pi-durable/package.json")
cd "$scratch/app"
echo '{"private":true,"type":"module"}' > package.json
npm install --prefer-offline --ignore-scripts --no-package-lock --no-audit --no-fund "$scratch/packages/"*.tgz "@earendil-works/chord@$chord"
npm ls --depth=0 | sed -n '2,$p'
node_modules/.bin/capsule-pi doctor "$PI_DOCKER_IMAGE"
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { openWorkspace, cleanupWorkspace } from "@capsule-sdk/pi-durable";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";

const options = { scope: "pack-smoke", conversationId: randomUUID(), stateDir: process.cwd(), image: process.env.PI_DOCKER_IMAGE };
const cli = (command, ...args) => JSON.parse(execFileSync("node_modules/.bin/capsule-pi",
  [command, options.stateDir, options.scope, options.conversationId, ...args], { encoding: "utf8" }));
const first = await openWorkspace(options);
try {
  assert.equal((await first.env.writeFile("proof.txt", "durable", ctx)).ok, true);
  await first.close();
  assert.equal(cli("status").sandboxId, first.sandboxId);
  const next = await openWorkspace(options);
  try {
    assert.equal(next.sandboxId, first.sandboxId);
    assert.equal(next.env.id, first.env.id);
    assert.deepEqual(await next.env.readTextFile("proof.txt", ctx), { ok: true, value: "durable" });
  } finally {
    await next.close();
  }
  assert.deepEqual(cli("cleanup", "0"), { active: false });
} finally {
  await first.close();
  assert.equal(await cleanupWorkspace(options, 0), false);
}
assert.equal(execFileSync("docker", ["ps", "--all", "--quiet", "--filter", "id=" + first.sandboxId], { encoding: "utf8" }).trim(), "");
console.log("Packed Pi Durable workspace recovered the same Docker sandbox and file, then cleaned up.");
JS
