# @capsule-sdk/core

Run a command in a local Docker sandbox, read its output, and clean up the container from JavaScript. The same sandbox methods work with other adapters that declare those capabilities.

## Install after the first npm release

In a Node.js 22+ project, run `npm install @capsule-sdk/core @capsule-sdk/docker`. Start Docker and check `docker info`. Pull the example image with `docker pull debian:bookworm-slim`, then follow [Run a sandbox](#run-a-sandbox).

## Try it before publication

Use Node.js 22+, pnpm 10.32.1, and a running Docker Engine. From the Capsule checkout, build the core and Docker packages and install their local tarballs in a new directory.

```sh
pnpm install --frozen-lockfile
pnpm --filter '@capsule-sdk/docker...' build
archives=$(mktemp -d)
pnpm --filter @capsule-sdk/core --filter @capsule-sdk/docker pack --pack-destination "$archives"
```

If you already have the tarballs, set `archives` to their absolute directory path and start here.

**Fresh HOME or CI.** Docker Desktop and OrbStack can use a named context stored in your home directory. In the configured shell, capture the active local Unix socket before switching homes:

```sh
docker context inspect "$(docker context show)" --format '{{.Endpoints.docker.Host}}'
```

For a `unix:///...` result, ensure the consumer can access that socket. In its shell, substitute the exact URI printed above:

```sh
unset DOCKER_CONTEXT
export DOCKER_HOST='unix:///absolute/path/to/docker.sock'
```

The adapter inherits this environment when it launches Docker. TLS and SSH contexts require their own configuration and credentials in the consumer. Continue once the preflight prints the server version.

```sh
demo=$(mktemp -d)
cd "$demo"
docker info --format '{{.ServerVersion}}'
npm init -y
npm install "$archives"/capsule-sdk-core-*.tgz "$archives"/capsule-sdk-docker-*.tgz
docker image inspect debian:bookworm-slim >/dev/null 2>&1 || docker pull debian:bookworm-slim
```

## Run a sandbox

Save this as `run.mjs` in the new app directory.

```js
import { Capsule } from "@capsule-sdk/core";
import { docker } from "@capsule-sdk/docker";

const capsule = new Capsule({
  adapter: docker({ pull: "never" }),
  policy: { network: { mode: "none" } }
});
const sandbox = await capsule.sandbox.create({ image: "debian:bookworm-slim" });
try {
  console.error("Container ID:", sandbox.handle.id);
  const result = await sandbox.exec({ command: ["echo", "hello from Capsule"] });
  if (result.exitCode !== 0) throw new Error(result.stderr);
  console.log(result.stdout.trim());
} finally {
  await sandbox.destroy();
}
```

Run `node run.mjs`. The process prints `hello from Capsule` after Docker executes the command in the container. The `finally` block removes the container on success or error. Copy the printed ID into `docker container inspect <id>` afterward. Docker should report `No such container` or `No such object`.

Commands can fail with a nonzero `exitCode` and a message in `stderr`. Inspect both fields before using the output. Keep `sandbox.destroy()` in `finally` so a failed command still releases the container. The packed SDK smoke runs in a clean project and checks that cleanup against Docker.

To check the operation receipt too, add `receipts: true` to the Capsule options, import `verifyReceipt` from `@capsule-sdk/core`, and run `console.log(verifyReceipt(result.receipt).valid)` after `exec`. Expect `true`.

[CLI quickstart and local provider emulation](https://github.com/EfeDurmaz16/capsule/blob/main/packages/cli/README.md)
