# @capsule-sdk/pi-durable

Pi persists conversations. Capsule recovers their isolated tool workspaces. Reopen both stores after a crash.

Use Node 22.19+ or 24 with Linux Docker. See the [real crash demo and benchmark](examples/README.md) for the pinned image, setup and timing protocol.

## Use in an application

Until release, pack core, docker and pi-durable together. See [the clean npm consumer](../../scripts/packed-pi-consumer.sh). Pin Pi Durable and pi-env to 1.10.0.

```js
import { openWorkspace } from "@capsule-sdk/pi-durable";
import { Harness } from "@earendil-works/pi-durable";

const options = {
  scope: tenantAndStoreId,
  conversationId: String(authorizedConversationId),
  stateDir: privateAbsoluteDirectory,
  image: process.env.PI_DOCKER_IMAGE
};
const workspace = await openWorkspace(options);
try {
  const harness = await Harness.open(storage, { models, registry, env: workspace.environment }, context);
  await runConversation(harness);
} finally {
  await workspace.close();
}
```

Authorize the conversation first. Include the Pi store identity in the scope because different databases reuse numeric IDs. The callback checks every call. Use one workspace per active conversation and drain calls before closing. Keep the state directory private, durable and outside the sandbox. All writers must share the same local filesystem and SQLite locking. A live writer blocks a second open. Process exit releases the lease. Separate machines need one state owner.

Call `destroy()` instead of `close()` to remove a live sandbox. Schedule cleanup for known idle conversations. The CLI takes an absolute directory, scope, conversation and, for cleanup, minimum idle milliseconds. Zero removes even a recently closed workspace.

```sh
capsule-pi status "$STATE_DIR" "$SCOPE" "$CONVERSATION"
capsule-pi cleanup "$STATE_DIR" "$SCOPE" "$CONVERSATION" 3600000
```

Status reads the saved route. Doctor checks the local image platform and packaged daemon. An unavailable, stopped or mismatched sandbox requires reconciliation. Preserve state and inspect provider records. Never replay an interrupted effect automatically.

## Provider limits

| Capability | Docker                                          | E2B (experimental)                                           |
| ---------- | ----------------------------------------------- | ------------------------------------------------------------ |
| Identity   | Local immutable digest, Capsule owner and scope | Template ID and metadata owner, no image digest proof        |
| Transport  | Verified daemon over docker exec -i             | Verified daemon via Python relay and E2B 2.20                |
| Limits     | 1 CPU, 512 MiB, 128 PIDs, network disabled      | Up to 2 CPUs, 2048 MiB, internet and public traffic disabled |
| Lifetime   | Explicit destroy or idle sweep                  | 300 seconds on create/connect, 120 requested on close        |
| Migration  | Source or destination                           | Destination only, live validation required                   |

Use the tested Node 22 Bookworm slim image or a trusted equivalent with root startup, Bash, UID 1000, /home/node and private cgroup v2. No host mounts. [E2B setup and live checks](cloud/README.md) require a dedicated template and provider credentials.

## Move selected files

Close the writer, then call `await migrateWorkspace(options, { provider: "e2b", image: templateId }, ["src/main.ts"])`. Reopen with the destination settings. The route changes only after SHA-256 readback. Failed restores leave the source active. If cleanup is pending, call `cleanupWorkspace(options)` without an idle threshold to reconcile retired or staged resources only.

Only listed regular files move. Review contents yourself. Name and content filters cannot detect every secret. Limits are 128 files, 1 MiB per file and 8 MiB total. Keep exported snapshots private and authenticate the expected digest separately. Process memory, metadata and external effects are outside the snapshot. A recovered workspace provides no exactly-once guarantee.
