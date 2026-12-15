# Worker drives

A trusted Node controller can keep a directory across worker runs, let several readers inspect a stable copy, or give a worker an independent writable fork. The `@capsule-sdk/bridge-worker` library returns mount plans valid for the duration of a callback. This API does not add bridge messages or automatically start a sandbox.

| Call                    | Local directory                                               | Vercel Sandbox                                                |
| ----------------------- | ------------------------------------------------------------- | ------------------------------------------------------------- |
| `create(key)`           | Private directory under the controller root                   | Randomly named drive in the configured project and region     |
| `withMount(id, run)`    | Writable host path for a bind mount                           | Read-write drive at `/workspace`                              |
| `withSnapshot(id, run)` | Temporary copy, removed on return or exception                | Ephemeral read-only snapshot taken when the sandbox mounts it |
| `fork(id, key)`         | Full independent directory copy                               | Writable provider fork with verified parent ID                |
| `destroy(id)`           | Remove the recorded directory after checking device and inode | Verify the current drive ID before deleting by ID             |

A writer excludes readers, forks and deletion. Multiple readers can run together. Keep the callback open until the worker has stopped and released its mount. Never reuse a plan after return. The journal coordinates controllers that share the same local SQLite file.

## Local capture with Fabric

Use a private controller root outside the project. Keep the journal and all sibling directories outside the guest. Bind only `source` to `target` and enforce `readOnly` in the container runtime. A snapshot uses a disposable copy, so the host controller itself still has write permission. Copies reject symlinks, hardlinks and special files. Keep other host writers out of the tree during capture.

```js
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { localDrives } from "@capsule-sdk/bridge-worker";

const drives = localDrives({ root: "/private/controller/drives", owner: "builds" });
const id = await drives.create("build-17");
await drives.withMount(id, async ({ source }) => {
  await writeFile(join(source, "index"), "hello");
});
const saved = await drives.withSnapshot(id, async ({ source }) => {
  const args = ["workspace", "create", "project", "--path", source, "--json"];
  return JSON.parse(execFileSync("fabric", args, { encoding: "utf8" }));
});
await drives.destroy(id);
execFileSync("fabric", ["workspace", "restore", "project", "--revision", saved.version, "--path", "restored"]);
```

Use a new workspace name, an absent restore path and an approved source tree. Fabric owns the saved version independently of the drive. The host CLI needs access to the files it captures.

## Vercel mount

Use a trusted owner, actual team and project IDs, one region and a private state path. Supply a token or a renewable credential provider. Keep Vercel credentials on the controller. Starting a sandbox and storing a drive can incur charges.

```js
import { Sandbox } from "@vercel/sandbox";
import { vercelDrives } from "@capsule-sdk/bridge-worker";

const { teamId, projectId, token } = credentials;
const drives = vercelDrives({
  binding: { account: teamId, project: projectId },
  owner: "builds",
  region: "iad1",
  statePath: "/private/controller/vercel-drives.sqlite",
  token
});
const id = await drives.create("build-18");
await drives.withMount(id, async (plan) => {
  const box = await Sandbox.create({ teamId, projectId, token, persistent: false, timeout: 60_000, networkPolicy: "deny-all", ...plan });
  try {
    await box.writeFiles([{ path: "/workspace/index", content: Buffer.from("hello") }]);
  } finally {
    await box.stop();
  }
});
const child = await drives.fork(id, "build-18-worker-a");
```

Use the same team and project when consuming the plan. Keep its region and empty failover list. Mount and write to a new drive before reading a snapshot or forking. Use `withSnapshot` for readers and `withMount(child, ...)` for isolated edits. Call `destroy(child)` and `destroy(id)` separately after use. Stop all writers first. The pinned Sandbox SDK 4.1.0 supports ephemeral snapshots. Named snapshots and cross-region transfers are outside this API.

## Ownership and recovery

- Preserve the journal across restarts. The trusted controller chooses the owner and scope. A caller-supplied owner string is not authentication.
- Repeating a successful create or fork with the same key and source returns the recorded ID. A deleted key stays retired. The next mount checks the backing resource again.
- If credential renewal fails before the creation or fork request reaches the transport, retry with the same key after restoring access.
- An ambiguous creation leaves a pending record and reports its generated name. Inspect that name in the original scope before manual recovery. The controller refuses to adopt a resource by name or to replay an uncertain mutation. Retry an unconfirmed delete to observe the current identity first.
- A controller crash leaves active leases blocked. Verify that all workers stopped before operator reconciliation. Do not share the root with untrusted processes or grant other principals control over the same drive names. The Vercel SDK resolves mounts and fork sources by name.
- The offline suite exercises actual SDK serialization against an injected HTTP transport. It does not measure provider performance or establish live mount behavior.

See [Vercel drive concepts](https://vercel.com/docs/sandbox/concepts/drives), [Drive SDK reference](https://vercel.com/docs/drives/sdk-reference) and the [Sandbox SDK changelog](https://github.com/vercel/sandbox/blob/main/packages/vercel-sandbox/CHANGELOG.md).
