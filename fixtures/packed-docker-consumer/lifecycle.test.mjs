import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { Capsule, verifyReceipt } from "@capsule-sdk/core";
import { docker } from "@capsule-sdk/docker";

test("a packed SDK consumer runs a sandbox and removes its container", async () => {
  const sdk = new Capsule({
    adapter: docker(),
    receipts: true,
    policy: { network: { mode: "none" }, limits: { timeoutMs: 60_000 } }
  });
  const image = process.env.SMOKE_IMAGE ?? "busybox:1.36.1";
  const sandbox = await sdk.sandbox.create({ image });
  const containers = () => execFileSync("docker", [
    "ps", "--all", "--quiet", "--no-trunc", "--filter", `id=${sandbox.handle.id}`
  ], { encoding: "utf8" }).trim();

  try {
    assert.ok(containers(), "Docker must see the created container");
    const path = "/workspace/input.txt";
    await sandbox.writeFile(path, "packed consumer\n");
    const result = await sandbox.exec({ command: ["cat", path] });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "packed consumer\n");
    assert.ok(result.receipt);
    assert.ok(verifyReceipt(result.receipt).valid);
    const failure = await sandbox.exec({ command: ["sh", "-c", "exit 7"] });
    assert.equal(failure.exitCode, 7);
  } finally {
    await sandbox.destroy();
    assert.equal(containers(), "", "destroy must remove the container");
  }
});
