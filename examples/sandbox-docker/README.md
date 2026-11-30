# Reconnect to a Docker sandbox after the caller exits

This example runs against a trusted local Docker Engine and an image already present on it. It records a unique owner before requesting a container. A new process can look up that owner and attach to the same container after an interruption.

From a built checkout, set `DOCKER_HOST` to your trusted local socket (for example `unix:///var/run/docker.sock` on Linux) and unset `DOCKER_CONTEXT`. Use a private directory for the intent and choose a unique container name.

```sh
state_dir="$(mktemp -d)"
node examples/sandbox-docker/reconnect.mjs create "$state_dir/intent.json" my-sandbox node:22
node examples/sandbox-docker/reconnect.mjs resume "$state_dir/intent.json"
```

Repeat only `resume` after an interruption. Keep the same intent file and Docker endpoint. `resume` uses the read-only `capsule.gc.scan` to find the exact owner label, then calls `capsule.sandbox.attach` with the container ID if exactly one match was observed running. The script prints the container ID. Embedded callers can use the sandbox returned by `attach` to execute commands, access files or destroy the container under their Capsule policy.

Docker accepts create and start separately. If the caller dies before start, a stopped container is unresolved. Zero matches, multiple matches, and a failed attach are also unresolved. Recovery never creates, starts or removes a container. A container observed running can subsequently exit. Docker labels are trusted within the Engine; callers who can create or relabel resources on that Engine must be trusted.

Clean up by destroying the attached sandbox or removing the observed container through Docker. Preserve the intent while its outcome is unresolved.
