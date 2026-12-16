# @capsule-sdk/cli

Run a command in a local Docker container, read its output and exit code, or exercise a provider API with a local emulator.

## Install after the first npm release

With Node.js 22+, run `npm install -D @capsule-sdk/cli`, then [run your first command](#run-your-first-command).

## Try the CLI before publication

From the Capsule checkout, use Node.js 22+ and pnpm 10.32.1 to pack the CLI with its workspace dependencies. npm installs the remaining third-party dependencies.

```sh
pnpm install --frozen-lockfile
pnpm --filter '@capsule-sdk/cli...' build
archives=$(mktemp -d)
pnpm --filter-prod '@capsule-sdk/cli...' pack --pack-destination "$archives"
```

Set `archives` to the tarball directory.

```sh
demo=$(mktemp -d)
cd "$demo"
npm init -y
npm install "$archives/"*.tgz
```

## Run your first command

With Docker running, prepare the image once and execute a job from your app directory:

```sh
docker info --format '{{.ServerVersion}}'
docker image inspect debian:bookworm-slim >/dev/null 2>&1 || docker pull debian:bookworm-slim
./node_modules/.bin/capsule run --image debian:bookworm-slim -- echo hello
```

Expect `hello` on stdout and exit code 0. The CLI writes a run summary to stderr and Docker removes the job container when the command finishes. For machine-readable output, add `--json` immediately after `run`.

Try a command failure from the same installed CLI:

```sh
status=0
./node_modules/.bin/capsule run --json --image debian:bookworm-slim -- sh -c 'printf "needs attention\\n" >&2; exit 7' || status=$?
printf 'Capsule exit status: %s\n' "$status"
```

The CLI returns status 7. Its JSON report contains `outcome: "ran"`, `job.exitCode: 7` and the command's message in `job.stderr`. Docker removes the job container after a command failure too. The package-install CI runs these lifecycle checks against a real Docker daemon.

## Preview Vercel runtime logs

Set `VERCEL_TOKEN` and supply the project and deployment IDs. This example reads up to 20 live records and stops after two seconds even if the stream goes quiet.

```sh
./node_modules/.bin/capsule edge logs --adapter vercel --project-id prj_example --id dpl_example --limit 20 --deadline-ms 2000 --json
```

Check `truncation.reason` for a record, byte or deadline limit. Omitting `--deadline-ms` keeps the SDK's 60-second deadline.

## Run an emulator

Run E2B with the installed CLI.

```sh
./node_modules/.bin/capsule emulate list --provider e2b --json
./node_modules/.bin/capsule emulate run --provider e2b --mode provider-http --json
```

The report includes `sandbox.create` and `sandbox.destroy`, their HTTP requests, and the resulting receipts. The E2B SDK talks to a loopback server with synthetic credentials. The server models the sandbox lifecycle in memory. To run a sandbox programmatically, follow the [Docker SDK quickstart](https://github.com/EfeDurmaz16/capsule/blob/main/packages/core/README.md).
