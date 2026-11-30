# Capsule CLI

`capsule` runs work on one runtime at a time, checks policy before each provider call, and records a receipt. This page is the CLI contract: what scripts and agents can depend on. Task-by-task usage is in the [operations guide](operations-guide.md); `capsule <command> --help` prints the options of each command.

Until the npm release, `capsule` means `node packages/cli/dist/index.js` after `pnpm build` in the repository.

## Commands

```text
capsule <command> [<action>] [options] [-- <command>...]
```

| Command                                                       | Does                                                                                |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `run`                                                         | Run a command in a one-off container; its stdout and stderr are the program's own   |
| `sandbox`                                                     | Create a sandbox, run one command in it, then destroy it                            |
| `gc`                                                          | Find what crashed or ended runs left behind, and remove it (asks first)             |
| `capabilities`                                                | Show what an adapter supports                                                       |
| `emulate list`, `emulate run`                                 | Discover and run offline provider scenarios                                         |
| `doctor`                                                      | Check this machine: Node, Docker, and provider credentials                          |
| `policy explain`                                              | Explain a policy decision without calling a provider                                |
| `receipt verify`, `receipt inspect`                           | Verify or inspect stored receipts                                                   |
| `audit export`                                                | Receipts and their policy decisions as JSONL, by time window (`--since`, `--until`) |
| `job`, `service`, `machine`, `edge`, `neon`                   | Provider operations                                                                 |
| `preview plan`, `preview create`, `preview destroy`           | Preview environments                                                                |
| `preset`, `select`, `compare`, `classify`                     | Planning reports                                                                    |
| `init`, `examples`, `adapter scaffold`, `live-test`, `verify` | Project and repository tools                                                        |
| `completion bash\|zsh\|fish`                                  | Shell completion script                                                             |

`capsule`, `capsule --help`, `capsule -h` and `capsule help` print the root help. `capsule <command> --help` and `capsule help <command>` print one command's help. A command with actions, run without one (`capsule receipt`), prints its help. `job` and `service` have documented default actions (`run` and `deploy`). Help goes to stdout, exits 0, and does no work: it does not read `capsule.config.json` or contact a provider.

`capsule --version` (or `-v`) prints only the version, at any depth. With `--json` it prints `{"version":"0.1.1"}`. When both `--help` and `--version` are given, help wins.

## Global options

| Option              | Effect                                                                      |
| ------------------- | --------------------------------------------------------------------------- |
| `--json`            | Print one JSON document on stdout; a failure prints one JSON line on stderr |
| `--non-interactive` | Never prompt                                                                |
| `--no-color`        | Turn off color                                                              |
| `--debug`           | Add the stack trace to a failure                                            |
| `-h`, `--help`      | Show help                                                                   |
| `-v`, `--version`   | Print the version                                                           |

## Parsing

Parsing is strict and happens before any work, before the config file is read, and before any provider is created:

- An unknown command or action fails with exit 2 and names it.
- An unknown option fails with exit 2, names it, and suggests at most one close match: `capsule capabilities --adaptr e2b` fails; it never falls back to the default adapter.
- An option that the command does not read fails with exit 2 (`capsule doctor --image busybox`).
- An extra positional argument fails with exit 2.
- The command a container runs goes after `--`, and only `run`, `sandbox` and `job run` accept one. `capsule run --image busybox echo hi` fails and asks for `--`; nothing is ever appended to a container command.
- A string option without a value, a boolean option with a value, and a `--port` that is not 1 to 65535 fail with exit 2.
- A known option is never read as another option's value: `capsule run --image --json` fails with `missing_value`. A value that starts with a dash can be attached with `=` (`--name=-x`).
- Without a command, only global options are allowed: `capsule --jsn` and `capsule --image busybox` fail with exit 2 instead of printing help.
- An invalid value for a command's own arguments (an unknown preset, example, provider or domain) fails with exit 2.

Each failure is two lines on stderr: the error, then a hint.

```text
$ capsule capabilities --adaptr e2b
Error: Unknown option --adaptr for capsule capabilities.
Did you mean --adapter? Run capsule capabilities --help for usage.
```

## Streams

stdout carries the answer and nothing else. Everything that is not data goes to stderr.

- `capsule run` and `capsule sandbox` write the program's stdout to stdout and its stderr to stderr, unchanged, then one line on stderr: `capsule: ran on docker, exit 3, receipt <id> in <file>`. The exit code is the program's. The receipt never goes to stdout; `--receipt-file <file>` (or `receipts.path` in `capsule.config.json`) appends it to a JSONL file. Without one the receipt is not saved, and the line says so.
- Report commands (`capabilities`, `doctor`, `preset list`, `select`, `compare`) print a table by default and JSON with `--json`.
- Other commands print JSON results.
- JSON on stdout is pretty-printed for a terminal and one compact line otherwise. Do not depend on whitespace or key order.

## JSON mode

With `--json`, a successful run prints exactly one JSON document on stdout and nothing on stderr. `run --json` holds both streams of the program:

```json
{
  "job": { "adapter": "docker", "image": "busybox", "command": ["sh", "-c", "work"], "status": "succeeded", "exitCode": 3, "stdout": "...", "stderr": "..." },
  "receipt": { "id": "..." },
  "outcome": "ran"
}
```

A failure prints nothing on stdout and one single-line JSON document on stderr:

```json
{ "status": "action_required", "reason": "unknown_option", "message": "Unknown option --adaptr for capsule capabilities.", "data": { "options": ["--adaptr"] } }
```

| Field                | Meaning                                                                                                                             |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `status`             | `action_required` when the run was blocked before any effect and a change of input or a confirmation lets it run; `error` otherwise |
| `reason`             | Stable snake_case code, listed below. Branch on this, never on `message`                                                            |
| `message`            | The human headline. Its wording can change                                                                                          |
| `next`               | Recovery commands, as `[{ "command", "argv" }]`, when there is one                                                                  |
| `data`               | Context, such as the SDK error `code` or the `operation` of an unknown outcome                                                      |
| `retryable`          | Present and `true` only when running the same command again is safe                                                                 |
| `userActionRequired` | Present and `true` when a person must confirm                                                                                       |

## Emulation

`capsule emulate list [--provider <name>] [--json]` lists the offline scenarios and their Capsule capability paths for each evidence mode. It works independently of project config and provider initialization.

`capsule emulate run --provider <name> [--mode <mode>] [--json]` defaults to `model` and returns a JSON result with the exercised operations, assertions, and cleanup outcome. Both modes use fixed inputs without project config or cloud credentials.

| Evidence mode   | What it proves                                                          |
| --------------- | ----------------------------------------------------------------------- |
| `model`         | Capsule operations were exercised against an in-process model           |
| `provider-http` | The actual Capsule adapter exercised a local provider HTTP API emulator |
| `runtime`       | A workload ran in a local runtime                                       |

All 15 providers have a `model` and a `provider-http` scenario. A provider HTTP scenario starts a fixture server on an ephemeral loopback port and runs the provider adapter with a clean working directory, home, and synthetic credentials. The Docker scenario uses the installed Docker CLI to call the fixture Engine API. It needs the Docker CLI on `PATH`.

Provider HTTP output includes observed request methods and paths, plus the Capsule receipts for those operations. The receipts record `supportLevel: "emulated"` and `metadata.providerEvidence: "provider-http"`. They attest to the selected adapter operations against the local provider API fixture. The catalog lists each tested operation. `runtime` currently exits with `unsupported_capability`. To check the full catalog from an installed tarball consumer, use [packed provider conformance](release-rollback.md#packed-provider-conformance).

## Exit codes

| Code           | Meaning                                               | Reasons                                                                                                                                                                                                                                  |
| -------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0              | Done, including help, version, and an empty result    |                                                                                                                                                                                                                                          |
| 1              | Operational failure                                   | `unsupported_capability`, `policy_denied`, `provider_auth`, `provider_rejected`, `rate_limited`, `provider_unavailable`, `pending`, `unknown_outcome`, `partial_failure`, `cleanup_failed`, `provider_error`, `failed`, `internal_error` |
| 2              | Usage error or missing input                          | `unknown_command`, `unknown_option`, `invalid_arguments`, `missing_value`, `unknown_adapter`, `invalid_config`, `action_required`                                                                                                        |
| 130            | Canceled: Ctrl+C, or a declined confirmation          | `canceled`                                                                                                                                                                                                                               |
| 128 + n        | Ended by signal n                                     |                                                                                                                                                                                                                                          |
| Program's code | `run` and `sandbox` exit with the program's exit code |                                                                                                                                                                                                                                          |

Some commands exit 1 for a negative report without an error: `doctor` when the selected adapter is not ready, `receipt verify` when a receipt is invalid, `preview plan` when validation fails, `preview destroy` when cleanup is `partial`, `verify providers` and `live-test validate` when a provider is not ready. SDK errors map by their `code` (for example `CAPSULE_OPERATION_OUTCOME_UNKNOWN` becomes `unknown_outcome`). An unknown outcome is not retryable: inspect the resource before running the command again.

## Non-interactive mode and consent

Capsule asks before a delete: `service delete`, `neon branch-delete`, `preview destroy`, and `gc`. The prompt goes to stderr and defaults to No; anything but `y` or `yes`, Ctrl+C, or Ctrl+D changes nothing and exits 130. `--yes` answers it.

A run is non-interactive when `--non-interactive` or `--json` is passed, `CI` is set, or stdin or stderr is not a terminal. A non-interactive run never reads stdin for an answer: a delete without `--yes` fails before any effect with exit 2, reason `action_required`, and a `next` command that adds `--yes`. `--yes` confirms only; `--force` keeps its provider meaning (force a delete where the provider supports it, or overwrite files for `init` and `adapter scaffold`).

`preview destroy` reads and validates the cleanup file before it asks, so a malformed or foreign plan fails first.

## Color

Color marks only the `Error:` prefix; the text says the same thing without it. Precedence, highest first: `--no-color`, a nonempty `NO_COLOR`, `FORCE_COLOR` (`0` turns it off), then whether stderr is a terminal (off for pipes and `TERM=dumb`). JSON and help are never colored.

## Environment and configuration

| Source                                                   | Effect                                                                                                                                                  |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Flags                                                    | Win over everything below                                                                                                                               |
| `capsule.config.json` in the working directory           | Default `adapter`, `policyFile`, and `receipts.path`. An invalid file fails commands that use it (reason `invalid_config`, exit 2). `doctor` reports it |
| Provider variables (`E2B_API_KEY`, `FLY_API_TOKEN`, ...) | Read by the adapters; `capsule doctor` shows which are set, never their values                                                                          |
| `CI`, `NO_COLOR`, `FORCE_COLOR`, `TERM`                  | Interaction and color, above                                                                                                                            |

With no adapter from a flag or the config, Capsule uses `docker`. An unknown adapter name fails with exit 2 and lists the valid names.

## Create a Fly Machine from JSON

Run `capsule machine schema --adapter fly --json` to get the schema. Save the workload as `machine.json`:

```json
{
  "name": "api",
  "image": "registry.example.com/api:v1"
}
```

```sh
capsule machine create --adapter fly --app-name my-app --region ams --config-file machine.json
```

Set `FLY_API_TOKEN` for authentication. `--app-name` overrides `FLY_APP_NAME`. The Fly API selects the region if `--region` is omitted. Use `--policy-file` and `--receipt-file` for the same policy and receipt handling as flag-based creation. The file accepts only `name` and `image`.

## Create an EC2 instance from JSON

Run `capsule machine schema --adapter ec2 --json` to get the schema. Save the workload as `machine.json`:

```json
{
  "name": "api",
  "image": "ami-0123456789abcdef0",
  "size": "t3.micro"
}
```

```sh
capsule machine create --adapter ec2 --region us-east-2 --config-file machine.json
```

Use an AMI available in the selected AWS region. The AWS SDK resolves credentials as it does for flag-based creation. Set the target region with `--region`, and optionally set `--subnet-id` and repeat `--security-group` for network selection. Use `--policy-file` and `--receipt-file` for the same policy and receipt handling as flag-based creation. The file accepts only `name`, `image` (AMI ID), and `size` (instance type). The qualified adapter name `aws.ec2` also works.

## Run a Docker sandbox from JSON

Run `capsule sandbox schema --adapter docker --json` to get the schema without Docker or a project config. Save this as `sandbox.json` and use a local Docker Engine. The image needs `sh` to start the sandbox's holding process.

```json
{
  "image": "node:22",
  "command": ["node", "-e", "console.log(process.argv[1])", "--", "hello from the sandbox"]
}
```

```sh
capsule sandbox --adapter docker --config-file sandbox.json --json
```

The array is passed as the executable and its arguments, including empty arguments. If you need shell interpretation, put the shell in the array explicitly. The CLI creates the sandbox for this invocation, runs the command, and attempts to destroy the sandbox when the command finishes or fails. Check the process exit code or `job.exitCode` in the JSON result to determine the command outcome. Docker uses its normal image pull policy. [Docker create](https://docs.docker.com/reference/cli/docker/container/create/) · [Docker exec](https://docs.docker.com/reference/cli/docker/container/exec/)

Use either a file or `--image` and the command after `--`. Select Docker explicitly for file mode. Shared policy and receipt flags can accompany the file. SDK consumers can import `DockerSandboxConfig`, `dockerSandboxConfigSchema`, and `parseDockerSandboxConfig` from `@capsule-sdk/docker`. Use the returned image with `capsule.sandbox.create` and the command with the sandbox's `exec` method.

## Run an E2B sandbox from JSON

Run `capsule sandbox schema --adapter e2b --json` to get the schema without E2B credentials or a project config. Save this as `sandbox.json` and set the `E2B_API_KEY` environment variable for the run.

```json
{
  "template": "base",
  "command": ["/bin/echo", "hello from E2B"],
  "timeoutMs": 60000
}
```

```sh
capsule sandbox --adapter e2b --config-file sandbox.json --json
```

`template` is an E2B template ID or alias. The optional `timeoutMs` sets the sandbox lifetime. The pinned E2B client rounds it up to seconds, and E2B applies provider and account limits. Capsule preserves literal command arguments, returns the command exit code, and attempts to destroy the sandbox after execution. The JSON result retains the selected template in `job.image`.

Use `--policy-file` to apply a Capsule policy and `--receipt-file` to save the receipt. Credentials and network settings belong to the provider environment and Capsule policy respectively. [E2B sandbox API](https://github.com/e2b-dev/e2b/blob/main/spec/openapi.yml)

## Run a Daytona sandbox from JSON

Run `capsule sandbox schema --adapter daytona --json` to get the schema without Daytona credentials or a project config. Save this as `sandbox.json` and set `DAYTONA_API_KEY` in the environment before running it.

```json
{
  "image": "node:22",
  "command": ["node", "-e", "console.log(process.argv[1])", "--", "hello from Daytona"]
}
```

```sh
capsule sandbox --adapter daytona --config-file sandbox.json --json
```

Daytona builds a sandbox from the image. Capsule preserves literal arguments, returns the command's exit code, and attempts to destroy the sandbox after execution. Use either the config file or the existing `--image` flag and command after `--`. Use `--policy-file` for network policy and `--receipt-file` to save the receipt. [Daytona sandbox creation](https://www.daytona.io/docs/en/typescript-sdk/daytona/) · [Daytona command execution](https://www.daytona.io/docs/en/typescript-sdk/process/)

### Modal one-shot sandbox config

Run `capsule sandbox schema --adapter modal --json` to print the schema. Save the following as `sandbox.json`.

```json
{
  "image": "debian:bookworm-slim",
  "command": ["printf", "%s\\n", "hello from Modal"]
}
```

```bash
capsule sandbox --adapter modal --app-name my-app --config-file sandbox.json --json
```

The app defaults to `capsule` and the existing Modal adapter creates it if it is missing. The Modal SDK reads credentials from the active Modal profile or `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`. Set `MODAL_ENVIRONMENT` to select an environment. The CLI preserves literal arguments, returns the command's exit code, and attempts to terminate the sandbox after execution. Use `--policy-file` for Capsule policy and `--receipt-file` to save receipts. The legacy `--image` flag and command after `--` remain available as a separate invocation. [Modal Sandboxes](https://modal.com/docs/guide/sandboxes)

## Submit a Kubernetes Job from JSON

Run `capsule job schema --adapter kubernetes --json` to get the Job schema without a kubeconfig or provider credentials. Save this as `job.json`.

```json
{
  "name": "demo-job",
  "image": "node:22",
  "command": ["node", "-e", "console.log('hello from the Job')"],
  "timeoutMs": 1501
}
```

```sh
capsule job run --adapter kubernetes --config-file job.json \
  --kubeconfig "$KUBECONFIG_FILE" --context "$KUBE_CONTEXT" --namespace preview --json
```

Capsule generates a Job name if the file omits it. Omitting `command` uses the image's default entrypoint and arguments. With a command array, Kubernetes expands `$(VAR)` in its command and argument fields and uses `$$` for a literal dollar sign. The Docker sandbox file passes its argument array directly to Docker. [Kubernetes command and argument fields](https://kubernetes.io/docs/reference/kubernetes-api/core/pod-v1/#Container)

`timeoutMs` becomes a Job active deadline in whole seconds. Capsule applies any lower policy timeout first, then rounds up. For example, a request of 4,001 milliseconds with a policy cap of 1,501 milliseconds sends a two-second deadline. The maximum of 9,223,372,036,000 milliseconds fits the Kubernetes controller’s duration representation. The Job uses `backoffLimit: 0` and `restartPolicy: Never`. The CLI reports the newly submitted Job as `running` and returns its ID. Use `capsule job status --adapter kubernetes --id <id>` with the same target flags to observe completion. [Kubernetes Jobs](https://kubernetes.io/docs/concepts/workloads/controllers/job/)

File mode takes the image, name, and command from the file. Shared policy and receipt flags can accompany the file. SDK consumers can import `KubernetesJobConfig`, `kubernetesJobConfigSchema`, and `parseKubernetesJobConfig` from `@capsule-sdk/kubernetes` and pass the parsed config to `capsule.job.run`.

## Invoke an existing Lambda function from JSON

Run `capsule job schema --adapter lambda --json` to print the invocation schema without AWS credentials. Save this example as `invoke.json`.

```json
{
  "image": "node:22",
  "command": ["node", "-e", "console.log('hello from the invocation payload')"]
}
```

```sh
capsule job run --adapter aws.lambda --config-file invoke.json --region us-west-2 \
  --function-name 'arn:aws:lambda:us-west-2:123456789012:function:my-function:staging' --json
```

`image` and the optional `command` are fields in the existing Capsule event payload. The function decides how to handle them. The invocation leaves deployed code, environment variables, and runtime image untouched.

Pass the target with `--function-name` as a function name, full ARN, or partial ARN. Append an alias or published version with `:qualifier`. Authentication uses the AWS SDK default credential chain. Use `--region` to select the endpoint, or omit it to use the AWS SDK region configuration. [AWS Lambda Invoke API](https://docs.aws.amazon.com/lambda/latest/api/API_Invoke.html)

File mode takes the workload only from the file. Use `--policy-file` and `--receipt-file` for the shared policy and receipt options. The existing synchronous call returns the function result, including a failed job when AWS reports a function error.

## Create a Neon branch from JSON

Run `capsule neon schema --json` to print the branch-create schema without a project config or credentials. Save this as `branch.json`.

```json
{
  "project": "spring-pine-123456",
  "name": "preview/pr-42",
  "parent": "br-main-123456"
}
```

```sh
capsule neon branch-create --config-file branch.json --json
```

`project` and `name` are required. Omit `parent` to use the project's default branch. Neon expects the parent branch ID. The file owns these three fields, so pass either the file or the `--project`, `--name`, and optional `--parent` flags. Use `NEON_API_KEY` for authorization and `--database` with `--role` if you want Capsule to retrieve a connection URI. The CLI redacts that URI in its output. [Neon branch API](https://neon.com/docs/reference/api/branches/create-project-branch)

## Deploy a Vercel edge module from JSON

```sh
capsule edge schema --adapter vercel --json
capsule edge --adapter vercel --config-file edge.json --project-name my-project --json
```

```json
{
  "name": "capsule-edge",
  "source": {
    "path": "./dist/index.js",
    "entrypoint": "api/index.js"
  }
}
```

The current working directory is the base for `source.path`. The adapter reads one UTF-8 module and uses its basename as the deployment path when `source.entrypoint` is omitted.

File mode requires `--adapter vercel`. Pass the optional project and deployment target as `--project-name` and `--target`. Use `VERCEL_TOKEN` for credentials. File mode supports the standard policy and receipt flags.

## Deploy a Cloudflare Worker from JSON

```sh
capsule edge schema --adapter cloudflare --json
capsule edge --adapter cloudflare --config-file worker.json --json
```

```json
{
  "name": "capsule-worker",
  "source": {
    "path": "./dist/worker.js",
    "entrypoint": "worker.js"
  }
}
```

The current working directory is the base for `source.path`. Supply a single built JavaScript module. When `source.entrypoint` is omitted, the adapter uses the basename of `source.path` as the module name. Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the environment. File mode accepts the standard policy and receipt flags. Use the flag-based command for route management. Cloudflare creates a version and deploys it when the script upload succeeds. [Cloudflare Worker upload API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update/)

## Deploy a service from JSON

Cloud Run, Azure Container Apps, ECS, and Kubernetes publish a JSON Schema for their supported service deploy file. Use either `cloud-run` or `gcp.cloud-run` to discover the Cloud Run schema and deploy the same file. Schema discovery needs only the adapter name and works without provider credentials. Save the schema for editor completion or for a tool that produces configuration.

```sh
capsule service schema --adapter cloud-run --json > cloud-run.schema.json
capsule service schema --adapter azure-container-apps --json > azure.schema.json
capsule service schema --adapter aws.ecs --json > ecs.schema.json
capsule service schema --adapter kubernetes --json > kubernetes.schema.json
```

For Cloud Run, save this as `cloud-run.json`. Use an image that the project can pull. The port is the HTTP port inside the container. When using `secretEnv`, the Cloud Run service identity needs access to the referenced Secret Manager versions. A variable name can appear in either `env` or `secretEnv`.

```json
{
  "name": "api",
  "image": "docker.io/library/nginx:1.28",
  "port": 80
}
```

```sh
capsule service deploy --config-file cloud-run.json --adapter cloud-run --project-id "$GOOGLE_CLOUD_PROJECT" --location us-central1 --json
```

For Azure, save this as `azure.json`. `internal` limits ingress to the Container Apps environment. `external` allows access beyond the environment subject to its networking. When ingress is present, set visibility explicitly. The transport defaults to `http`.

```json
{
  "name": "api",
  "image": "docker.io/library/nginx:1.28",
  "ingress": { "port": 80, "visibility": "internal" }
}
```

```sh
capsule service deploy --config-file azure.json --adapter azure-container-apps --json
```

For ECS, save this as `ecs.json`. Use an existing Fargate task definition. Its container configuration supplies the image, ports, environment variables, and secrets. `desiredCount` is a non-negative integer in units of tasks and defaults to 1. ECS applies its own service quotas.

```json
{
  "name": "api",
  "desiredCount": 1
}
```

```sh
capsule service deploy --config-file ecs.json --adapter aws.ecs \
  --cluster "$ECS_CLUSTER" --task-definition "$ECS_TASK_DEFINITION" \
  --container-name "$ECS_CONTAINER_NAME" --subnet "$ECS_SUBNET" --json
```

`ecs` and `aws.ecs` select the same adapter. The shared ECS adapter requires a container name for task operations. CreateService takes the container configuration from the task definition. Provide at least one subnet for the Fargate service. The CLI leaves task public IP assignment disabled, so the subnets need a route to the image registry. Use `--region` to override the AWS SDK region and repeat `--security-group` if needed. A successful create returns `deploying` while ECS starts the tasks. [Fargate task networking](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-tasks-services.html#fargate-task-networking)

For Kubernetes, save this as `kubernetes.json`. The Deployment and Service use the same name and share the listed TCP ports. Each port must be unique, and one explicit visibility applies to every port. `internal` creates a `ClusterIP` Service. `external` requests `LoadBalancer`. The cluster's controller and networking determine whether a load balancer is provisioned and where it is reachable. Kubernetes normally allocates a NodePort for each LoadBalancer port. [Kubernetes Service types](https://kubernetes.io/docs/concepts/services-networking/service/#publishing-services-service-types) · [LoadBalancer NodePort allocation](https://kubernetes.io/docs/concepts/services-networking/service/#disabling-load-balancer-nodeport-allocation)

```json
{
  "name": "api",
  "image": "registry.example/my-api:1.0",
  "visibility": "internal",
  "ports": [8080, 9090]
}
```

```sh
capsule service deploy --config-file kubernetes.json --adapter kubernetes \
  --kubeconfig "$KUBECONFIG_FILE" --context "$KUBE_CONTEXT" --namespace preview --json
```

Supply the cluster and credentials through the kubeconfig. `--context` selects the kubeconfig context. `--namespace` selects the target namespace and defaults to `default`.

Set your normal provider credentials and target before deploying. See the [Cloud Run](real-provider-quickstarts.md#cloud-run), [Azure](real-provider-quickstarts.md#azure-container-apps), [ECS](real-provider-quickstarts.md#ecsfargate), and [Kubernetes](real-provider-quickstarts.md#kubernetes) quickstarts. A deploy may create billable resources. The CLI validates the selected file before any provider request. Use either a deployment file or the workload flags `--name`, `--image`, `--port`, and `--secret-env`. Select the adapter explicitly. Its target flags and the shared policy and receipt flags can accompany a file.

SDK consumers can import `CloudRunServiceDeployConfig`, `cloudRunServiceDeployConfigSchema`, and `parseCloudRunServiceDeployConfig` from `@capsule-sdk/cloud-run`. The Azure equivalents are `AzureServiceDeployConfig`, `azureServiceDeployConfigSchema`, and `parseAzureServiceDeployConfig` from `@capsule-sdk/azure`. The ECS equivalents are `ECSServiceDeployConfig`, `ecsServiceDeployConfigSchema`, and `parseECSServiceDeployConfig` from `@capsule-sdk/ecs`. The Kubernetes equivalents are `KubernetesServiceDeployConfig`, `kubernetesServiceDeployConfigSchema`, and `parseKubernetesServiceDeployConfig` from `@capsule-sdk/kubernetes`. Each parser returns a spec for `capsule.service.deploy`. Each file profile covers the input fields in its schema. Use the existing SDK operation spec for additional supported options.

## gc

A run can die before it cleans up: `kill -9`, a crash, a closed laptop. `capsule gc` finds what it left and removes it.

On an adapter that can list what it labelled (Docker today), `run`, `job run` and `sandbox` write a job lease before the first provider call, and every create carries two labels: `capsule_operation` (new per create) and `capsule_job`. The lease names the host and process. A run that returns deletes it (for `sandbox`, once the sandbox is destroyed); any other end leaves it, marked ended. Leases live in `CAPSULE_STATE_DIR/jobs`, else `XDG_STATE_HOME/capsule/jobs`, else `~/.local/state/capsule/jobs`, so `gc` works from any directory on the same machine.

`gc` lists every container with a `capsule_operation` label and decides for each one:

| Owner     | Meaning                                                              | gc         |
| --------- | -------------------------------------------------------------------- | ---------- |
| `live`    | the lease's process is running                                       | keeps it   |
| `exited`  | the lease's process is gone (killed or crashed)                      | removes it |
| `ended`   | the run ended without removing it                                    | removes it |
| `unknown` | no job label, no lease on this machine, or a lease from another host | keeps it   |

`gc --dry-run` only reports. Without it, `gc` prints the report to stderr and asks; without a terminal it needs `--yes` (exit 2, `action_required`). The answer covers the resources shown: each removal gets its own grant, made then, valid for 60 seconds, scoped to `sandbox.destroy` alone and that one resource. A grant that allows anything else (a create, `edge.version`, `service.update`) is refused, so the grant that made or changed something never removes it. Every removal writes a `sandbox.destroy` receipt with `metadata.gc` (the owner verdict) and `metadata.reason` (`--reason`), and counts as `removed` only when a second listing no longer shows it; otherwise it is `unconfirmed`. Job containers are reported and `skipped`. Without `--dry-run`, `gc` then deletes every lease on this machine for this adapter whose job ended or whose process is gone and that has nothing listed any more: its resources were removed, or it failed or was killed before it created anything. Exit 1 (`cleanup_failed`) when any residual is `denied`, `failed` or `unconfirmed`.

A reused process id reads as `live`, so a resource can be kept that could have gone; it is never the other way round.

## Cloud adapter namespaces

Run `capsule adapter namespaces` to discover qualified AWS and Google Cloud targets. Add `--json` to read each target's CLI availability and SDK package.

```sh
capsule adapter namespaces --json
capsule capabilities --adapter gcp.cloud-run --json
```

`aws.ec2`, `aws.ecs`, `aws.lambda`, and `gcp.cloud-run` are accepted in `--adapter` and in the `adapter` field in `capsule.config.json`. They select the same service adapter as `ec2`, `ecs`, `lambda`, and `cloud-run`. Reports, receipts, and generated project configuration use the existing service adapter names. Discovery lists `gcp.gce` with its SDK package. Use `@capsule-sdk/gce` to run that adapter.

## doctor

`capsule doctor` checks the machine it runs on, not Capsule's repository: the Node version, whether Docker answers, whether `capsule.config.json` is present and valid, and the provider credential variables. It exits 0 when the selected adapter (`--adapter`, the config, or `docker`) can be used now: Docker reachable for `docker`, required variables set for a cloud adapter. Otherwise it exits 1 and says what is missing on stderr. Adapters that also read a default credential chain (AWS, Google Cloud, Kubernetes) are not blocked by a missing variable. `--provider <name>` limits the credential table.

## Output that is not covered

Error text, help text, table layout and the human receipt line are for people and can change between versions. JSON shapes, reasons, exit codes, option names and stream assignments are the contract; a change to them is a breaking change and is recorded in the changelog.
