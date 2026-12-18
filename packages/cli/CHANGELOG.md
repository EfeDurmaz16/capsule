# @capsule-sdk/cli

## 0.2.0

### Minor Changes

- 5607f88: Add `capsule audit export --receipt-file <file> [--since <time>] [--until <time>]`: streams one JSON line per stored receipt and one per its policy decision, for receipts that started in `[since, until)`, for a log or SIEM pipeline. Bounds are ISO 8601 dates or times (a date alone is midnight UTC); anything else is a usage error. With a bound, a receipt whose `startedAt` is not a time is left out and named on stderr instead of dropped silently.
- 87f2f75: Reject unknown adapter names instead of falling back to Docker.

  An explicit `--adapter`, a `capsule.config.json` adapter or a preview config adapter that Capsule does not know now fails before any provider is created, and the error lists the valid names. Docker is still the default when no adapter is selected at all. Known `mock-*` adapter names now select the matching mock adapter for every command instead of silently running Docker.

- 44ccd31: The `capsule` command now keeps a stable contract, documented in `docs/cli.md`.

  - `--version` (or `-v`) prints only the version. Help (`--help`, `-h`, `help <command>`) prints per-command usage, options and examples on stdout and exits 0.
  - Parsing is strict. An unknown command, action or option, an option the command does not read, or a stray argument exits 2 with a one-line hint before any work; a typo such as `--adaptr` no longer falls back to the default adapter. The command a container runs must follow `--`.
  - `capsule run` and `capsule sandbox` forward the program's stderr, keep its stdout unchanged, and print the receipt as one line on stderr instead of JSON on stdout. With `--json` they print one document with both streams and the receipt.
  - Failures exit 1 (operational) or 2 (usage), 130 when a confirmation is declined. With `--json` a failure prints one JSON line on stderr with a stable `reason`; SDK error codes map to reasons in one place.
  - `capsule doctor` checks the user's machine (Node, Docker, `capsule.config.json`, credential variables) instead of Capsule's own repository, and exits 0 when the selected adapter is ready.
  - `service delete`, `neon branch-delete` and `preview destroy` ask before deleting. Without a terminal, in CI, or with `--non-interactive`, they need `--yes`.
  - Color is off unless stderr is a terminal; `--no-color`, `NO_COLOR` and `FORCE_COLOR` are honored. JSON on stdout is compact unless stdout is a terminal.
  - The published bundle is minified with function names kept, and declaration maps are no longer packed.

- 309ea66: Enforce the configured policy on CLI executions.

  `--policy-file`, or `policyFile` from `capsule.config.json` when the flag is absent, was only read by `capsule policy explain`. It is now loaded once, frozen, and passed to every Capsule the CLI creates for `run`, `sandbox`, `job`, `service`, `machine`, `edge`, `neon` and `preview plan/create/destroy`, including each preview child. A denied policy (for example `approvals.required` with no grant) now stops the command before any provider call, and `network.mode: "none"` reaches the Docker arguments. A selected policy file that is missing, is not JSON, is not an object, has an unknown top-level section or an invalid `network.mode` fails before any provider is created. Projects scaffolded by `capsule init` will now have their scaffolded policy applied, including its deny-all `secrets.allowed: []` and output limits.

- cdd11fa: Load provider adapter packages only when a command selects them.

  Help, shell completion, preset, receipt and policy commands no longer import every provider SDK at startup. On a local Node 22 run, `capsule completion bash` went from about 0.42 s and 210 MB peak RSS to about 0.03 s and 50 MB; commands that select one adapter load only that package. Programmatic callers note: the exported `compareProviderCapabilities()` and `selectProvidersForRecipe()` helpers now return Promises and must be awaited.

- 804720d: `capsule neon branch-create` and `capsule neon branch-delete` now use the Neon adapter without needing `--adapter neon`.

  An explicit `--adapter` wins over `capsule.config.json`, and whichever is present must be `neon` or `mock-neon`. A contradictory selection, such as a project config with `adapter: "docker"`, is rejected with a message instead of being rerouted to another provider.

- c69c0d5: Bind preview cleanup files by graph-local resource ref and validate them before destroy.

  `capsule preview create --cleanup-file` now joins each resource to its cleanup action by the preview graph's resource `ref` instead of the provider-native id, and writes that `ref` on every resource. Before, two resources with the same native id (for example Neon branches of the same name in two projects) could both record the same action and spec. `capsule preview destroy` now validates every action field instead of casting the file, and passes the recorded plan to `@capsule-sdk/preview`, which rejects a foreign `previewId`, a tampered action identity or an ambiguous legacy action with `PreviewCleanupPlanError` before the first delete. `--hard-delete`, `--force` and `--reason` apply to the bound action. Files written before refs existed are still accepted when each action matches exactly one resource.

- 6625794: Support native Secret Manager references when creating a Cloud Run service. The CLI accepts repeatable `--secret-env NAME=SECRET:VERSION` flags when deploying to Cloud Run.
- 3e0960a: Add a strict Docker one-shot sandbox JSON file with an image and literal command arguments. Discover the schema with `capsule sandbox schema --adapter docker --json`.
- 82f8d83: Add strict one-shot E2B sandbox JSON configuration with a template, literal command arguments, and optional sandbox lifetime. Discover the schema with `capsule sandbox schema --adapter e2b --json`.
- 48e6562: Add a typed JSON service deploy profile for ECS. Discover and use the same closed configuration file with either the `ecs` or `aws.ecs` adapter name.
- 4558767: Accept a strict JSON config for Fly machine creation and expose its schema through the CLI.
- 97447de: Add `capsule gc`. On Docker, `run`, `job run` and `sandbox` now write a job lease before the first provider call and label what they create, so a run killed mid-create leaves a residual that `capsule gc` reports (`--dry-run`) and removes after consent (`--yes` without a terminal), one fresh grant and one receipt per removal, then deletes the leases of finished runs that left nothing. Leases live in `CAPSULE_STATE_DIR/jobs`, then `XDG_STATE_HOME/capsule/jobs`, then `~/.local/state/capsule/jobs`.
- 544b0b2: Add a strict Kubernetes Job run config with an image, optional name and argv, and an optional Job deadline in milliseconds. Discover the schema with `capsule job schema --adapter kubernetes --json`.
- a4fe26a: Add a strict Kubernetes service deploy profile with one explicit visibility shared by every TCP port. Discover its JSON Schema with `capsule service schema --adapter kubernetes --json`.
- f718edf: Add strict JSON configuration for Neon branch creation. Discover the schema with `capsule neon schema --json` and pass a valid file to `capsule neon branch-create --config-file`.
- fd785e6: Add offline provider scenario discovery and model execution to the Capsule CLI. Reports identify the evidence mode and refuse unavailable modes.
- a3f6311: Exercise real provider adapters against local provider API fixtures with `capsule emulate run --mode provider-http`. Report the observed requests and receipts with emulated evidence. Refuse provider HTTP emulator evidence in previews that require real providers.
- 30378cf: Discover AWS and Google Cloud adapter namespaces and use qualified aliases with existing CLI adapter factories.
- 1bd378e: Embed a V8 code cache when building the standalone bridge worker and support
  `--no-code-cache` for a plain build. Reduce temporary allocations in log
  collection and handle split UTF-8 at Docker capture limits. Add opt-in
  `artifactBatch: "trusted-node"` collection for small files in trusted Linux
  containers. Expose Vercel runtime log limits and deadlines in `capsule edge logs`.
- 316dcc4: Publish typed service deploy config parsers and JSON Schema for Cloud Run and Azure Container Apps. Discover a schema with `capsule service schema --adapter <name> --json` and deploy a valid file with `capsule service deploy --config-file <file> --adapter <name>`.
- c9428be: Add strict JSON configuration for Vercel edge deployments. Discover the schema with `capsule edge schema --adapter vercel --json` and pass a valid file to `capsule edge --adapter vercel --config-file`.

### Patch Changes

- 72d873a: Concurrent sandbox sub-operations no longer silently drop receipts: adapter emission is tracked per operation instead of being inferred from the shared receipts array length. The default redaction profile now covers everything the receipt verifier flags (AWS access key ids, postgres connection URLs, password= fragments) from one shared credential pattern, and receipt command, source, and cwd fields are redacted at creation as defense in depth. The CLI preview cleanup file gained its own format identifier, capsule.cli.preview-cleanup-file.v1, while still accepting files written with the previous shared string.
- c09b0c0: The `capsule` command now runs when node starts it through a symlink, which is how npm links package bins on macOS and Linux and how paths under `/tmp` resolve on macOS. It compared `process.argv[1]` with the module URL as strings, so started through a link it exited 0 without running any command. Both paths are now resolved before comparing.
- 6022c00: Close gaps in the CLI contract.

  - Ctrl+C or Ctrl+D at a delete prompt now cancels with exit 130 instead of exiting 0 with nothing printed.
  - A value-taking option no longer reads a known option as its value: `capsule run --image --json` fails with `missing_value`. Errors and results use the output mode from the same parse.
  - An unknown option, or a command option given without a command, exits 2 instead of printing help.
  - An invalid value for a command's own arguments (unknown preset, example, provider, domain, or a missing `--domain`) exits 2 with a usage reason instead of exit 1 and `failed`.
  - A malformed `capsule.config.json`, policy, preview or spec file fails with the new reason `invalid_config` (exit 2) instead of `internal_error`.
  - `--help` wins over `--version` when both are given.
  - The human `run` line says when a receipt was not saved.

- 4cf28ff: `capsule live-test plan` and `live-test validate` now list the optional switches that the live suites already read: `CAPSULE_CLOUD_RUN_JOB_IMAGE` for the billable Cloud Run job smoke, and `CAPSULE_CLOUDFLARE_LIVE_DEPLOY` and `CAPSULE_CLOUDFLARE_LIVE_ROLLBACK` for the Cloudflare deploy and rollback smokes. The plans also say that the dispatched live workflow does not set these switches. Required env, cost gates and commands are unchanged. A parity test now keeps the CLI plan, `scripts/live-test-matrix.mjs`, the `@capsule-sdk/test-utils` gates and the workflow secret mapping in step.
- f7e7348: Keep recovery bindings when `capsule preview create` fails part-way.

  When creation fails after some resources exist, the CLI now writes their cleanup bindings, and any residual locator from the failed step, to `--cleanup-file` before it rethrows, so `capsule preview destroy --cleanup-file <file>` can remove them. Without `--cleanup-file` the same bindings are printed to stderr. Before, nothing was written or printed and the created resources could only be found in the error message. Cleanup files now also carry an optional `residual` field per resource, which `preview destroy` validates and reports as leaked when no cleanup action exists for it.

- ad23c6c: Preview cleanup no longer reports `partial` for resource kinds that have no cleanup action by design. Edge and job resources resolve to an `unsupported` disposition, and the overall cleanup status is now `cleaned`, `unsupported`, or `partial`; `capsule preview destroy` exits 0 when the only leftovers are unsupported and exits non-zero only for real failures. Its summary gains a `partial` bucket so partial dispositions are visible.

  `capsule receipt verify` gains `--public-key <path-or-value>` to authenticate ed25519 receipt signatures against `verifyReceipt`. Under `--require-signature`, a present-but-unverified signature now fails unless the caller passes `--allow-unverified-signatures`. An empty but readable store adds an explicit `receipts: 0` note and stays exit 0 except under `--require-signature`.

  Commands now resolve `capsule.config.json` from the working directory, applying its `adapter`, `receipts.path`, and `policyFile` when the matching flag is absent; explicit flags still override the file. The init plan notes that the scaffolded policy denies all environment keys by default.

  `capsule policy explain` coerces a string `now` from the spec file into a `Date` and rejects invalid dates with a clear error instead of a `TypeError`, and routes `approval.reason` and resource name/id/path fields through redaction before printing.

- 0f9dfde: The adapter package scaffold now names its `runCapsuleAdapterContract` test "passes the guard-only adapter contract checks", because that runner checks declarations and guards only and runs no successful lifecycle.
- 103b943: Reject wrongly typed config values and unknown policy fields instead of dropping them.

  A `capsule.config.json` whose `adapter` or `policyFile` is present but not a string (an array, an object or `null`), or whose `receipts` block has a wrongly typed `enabled` or `path`, now fails before any provider is created. Before, such a value was ignored, so the command ran on the Docker default with no policy. A `capsule.config.json` that exists but cannot be read (for example a permission error or a directory) now fails too; only a missing file means "no config". A policy file now also rejects unknown fields inside a known section (for example `approvals.requried`), wrongly typed field values and an unknown `secrets.redactionProfile`, since policy evaluation reads fields by exact name and would otherwise skip the restriction.

- 3fd62fe: Update the Daytona SDK to the 0.214 release line to pick up patched telemetry dependencies. Keep HTTP lifecycle polling and wait for deletion to finish before reporting cleanup.
- f89881a: Add a Daytona one-shot sandbox JSON config and credential-free schema to the CLI. The config selects the image and literal command arguments.
- b14410b: Credential-shaped tokens (Bearer values, provider key prefixes, JWTs) are now redacted from Capsule-observed logs, receipts, and errors on every redaction profile, not only under `redactionProfile: "strict"`; matching is case-insensitive to stay consistent with `verifyReceipt`. The strict profile still adds the broad long-token catch-all. `capsule doctor` now reports Node versions below 22 as unsupported, matching the declared engines floor. The Azure Container Apps adapter reads HTTP status from the provider error classification as a fallback when detecting missing jobs.
- f3a9a8e: Support strict JSON workload files and schema discovery for invoking existing AWS Lambda functions through `capsule job run`.
- aa604d6: License metadata unified to MIT across every package, matching the repository LICENSE and README; each package now ships the LICENSE text in its tarball. The dead `packages/core/src/domains/` re-export barrel was removed (it was never exported or built).
- 9ed60f4: Stop packing declaration files the package's `types` entry never reaches, and declaration maps for core and docker, which pointed at sources the packages do not ship. What a consumer can import is unchanged.
- 2856feb: `@capsule-sdk/core` gains three preset factories and an exported policy validator. `ciJobPreset` wraps `nodeJobPreset` with CI defaults (CI=true env, 15 minute timeout). `dockerLocalAgentPreset` wraps `nodeSandboxPreset` for a locally sandboxed Docker agent with a deny-by-default network. `costLimitedPreviewPreset` wraps `previewEnvironmentPreset` and adds a `policy.cost.maxUsd` spend cap (default $5). `validatePresetAgainstPolicy(preset, policy)` returns structured findings for allowlist, cost, ttl, and timeout issues; the previous private validators now delegate to it.

  `@capsule-sdk/presets` gains `cloudflareNeonPreviewPreset` and `vercelNeonPreviewPreset`, composing the existing edge and Neon presets the same way `flyVercelNeonPreviewPreset` does, and a static `presetCatalog` describing every core and provider preset for discovery.

  `@capsule-sdk/cli` gains `capsule receipt inspect --receipt-file <path> [--id <receiptId>]` (pretty-prints stored receipts without validating them), `capsule preset list` (table or `--json`) and `capsule preset explain <id>` over the catalog, and `capsule preview plan --config-file <path>` (a side-effect-free dry-run report). `capsule doctor` now honors `--provider` when filtering credential diagnostics.

- f2e11e9: `JsonlReceiptStore` gains `iterate()`, an async iterator that reads receipts one line at a time: only one 1 MiB read chunk, the current line and the receipt being yielded stay in memory, and breaking out of the loop closes the file. `readAll()` now collects the same reader, in 4 MiB chunks, instead of reading and splitting the whole file, so it no longer holds the file text next to the parsed receipts, with the same order, blank-line handling, missing-file result and `path:line` corruption errors. Both read a regular file up to its size when the read started, as `readFile` did, and no longer fail on files larger than the maximum string length. New `maxLineBytes` option (store or per read, default 16 MiB, exported as `DEFAULT_MAX_JSONL_LINE_BYTES`): a longer line fails with its line number. `capsule receipt verify` verifies receipts as they stream and `receipt inspect --id` keeps only the matching receipts; their output is unchanged, and a corrupt line part-way still reports the store unreadable with no partial results.
- 03ec1d4: Trim five trivial single-call example packages (`deployment-model`, `edge-model`, `database-branch-model`, `machine-model`, `job-docker`) whose API calls are already shown in the README Domains section, and drop them from the changesets ignore list, root `tsconfig.json` references, and CLI example classification.

  Migrate the CLI argument parser to `node:util` `parseArgs` (non-strict token mode). Every flag and behavior is preserved: single-value flags, repeatable `--domain`/`--route`/`--subnet`/`--security-group`, boolean flags, numeric `--port`, and unknown tokens still falling through into `rest` in their original order.

- Updated dependencies [807405a]
- Updated dependencies [e1f022d]
- Updated dependencies [fc02fac]
- Updated dependencies [72d873a]
- Updated dependencies [41120a7]
- Updated dependencies [3b40bda]
- Updated dependencies [c7f63f3]
- Updated dependencies [276d42e]
- Updated dependencies [d4f0ec1]
- Updated dependencies [fbae6f0]
- Updated dependencies [ad23c6c]
- Updated dependencies [f1795f8]
- Updated dependencies [c0bdaba]
- Updated dependencies [4593eb0]
- Updated dependencies [6625794]
- Updated dependencies [d0bd531]
- Updated dependencies [d4f0ec1]
- Updated dependencies [7c04e64]
- Updated dependencies [4aba7ff]
- Updated dependencies [ce5ce4e]
- Updated dependencies [bcb76a4]
- Updated dependencies [70cee7f]
- Updated dependencies [0f6ef03]
- Updated dependencies [42953dc]
- Updated dependencies [6488af5]
- Updated dependencies [45d50ee]
- Updated dependencies [a0d12be]
- Updated dependencies [1488e6a]
- Updated dependencies [fd7307a]
- Updated dependencies [e65957b]
- Updated dependencies [cf1ba2a]
- Updated dependencies [33ef838]
- Updated dependencies [3fd62fe]
- Updated dependencies [8d6ac02]
- Updated dependencies [b14410b]
- Updated dependencies [243ad90]
- Updated dependencies [048a7cf]
- Updated dependencies [9384ef9]
- Updated dependencies [8978e21]
- Updated dependencies [44af187]
- Updated dependencies [0bc3612]
- Updated dependencies [d15cbb5]
- Updated dependencies [469b9fe]
- Updated dependencies [8d79470]
- Updated dependencies [b333df7]
- Updated dependencies [3e0960a]
- Updated dependencies [8478955]
- Updated dependencies [6a3de72]
- Updated dependencies [ab7b603]
- Updated dependencies [979a67d]
- Updated dependencies [82f8d83]
- Updated dependencies [5b22cf6]
- Updated dependencies [b63ab96]
- Updated dependencies [c6dbad7]
- Updated dependencies [da2d15a]
- Updated dependencies [3ef4c9a]
- Updated dependencies [b5d1a87]
- Updated dependencies [4f742dd]
- Updated dependencies [4b7ca1e]
- Updated dependencies [80c89cb]
- Updated dependencies [48e6562]
- Updated dependencies [641edf5]
- Updated dependencies [df0632d]
- Updated dependencies [bc69c09]
- Updated dependencies [e98375d]
- Updated dependencies [50858a5]
- Updated dependencies [f82ce34]
- Updated dependencies [77f3c8b]
- Updated dependencies [932eac6]
- Updated dependencies [fb7d0c4]
- Updated dependencies [6c9edbd]
- Updated dependencies [faa6dc7]
- Updated dependencies [544b0b2]
- Updated dependencies [6a08ec3]
- Updated dependencies [0e9066a]
- Updated dependencies [0fd7cd3]
- Updated dependencies [d996e65]
- Updated dependencies [1669587]
- Updated dependencies [b82bc6a]
- Updated dependencies [a4fe26a]
- Updated dependencies [d4f0ec1]
- Updated dependencies [046d3b3]
- Updated dependencies [210374e]
- Updated dependencies [9740e4b]
- Updated dependencies [297753f]
- Updated dependencies [aa604d6]
- Updated dependencies [78f0b9a]
- Updated dependencies [73835ae]
- Updated dependencies [92acb2a]
- Updated dependencies [65aa385]
- Updated dependencies [de65056]
- Updated dependencies [e2c9cde]
- Updated dependencies [9c9340d]
- Updated dependencies [9ed60f4]
- Updated dependencies [2856feb]
- Updated dependencies [8a5abed]
- Updated dependencies [913af61]
- Updated dependencies [467b824]
- Updated dependencies [263c73d]
- Updated dependencies [ab0d1ea]
- Updated dependencies [e07e2e0]
- Updated dependencies [ff28c78]
- Updated dependencies [0d44630]
- Updated dependencies [e907c2d]
- Updated dependencies [031fcf5]
- Updated dependencies [7e0bd5a]
- Updated dependencies [951af73]
- Updated dependencies [a3f6311]
- Updated dependencies [0492e0e]
- Updated dependencies [99f9da8]
- Updated dependencies [1bd378e]
- Updated dependencies [2dc1196]
- Updated dependencies [316dcc4]
- Updated dependencies [0e0d6da]
- Updated dependencies [575c614]
- Updated dependencies [f2e11e9]
- Updated dependencies [f78c06f]
- Updated dependencies [d561f4c]
- Updated dependencies [e4909ef]
- Updated dependencies [004c553]
  - @capsule-sdk/azure@0.2.0
  - @capsule-sdk/cloud-run@0.2.0
  - @capsule-sdk/cloudflare@0.2.0
  - @capsule-sdk/daytona@0.2.0
  - @capsule-sdk/e2b@0.2.0
  - @capsule-sdk/fly@0.2.0
  - @capsule-sdk/kubernetes@0.2.0
  - @capsule-sdk/lambda@0.2.0
  - @capsule-sdk/modal@0.2.0
  - @capsule-sdk/neon@0.2.0
  - @capsule-sdk/vercel@0.2.0
  - @capsule-sdk/core@0.2.0
  - @capsule-sdk/docker@0.2.0
  - @capsule-sdk/ec2@0.2.0
  - @capsule-sdk/ecs@0.2.0
  - @capsule-sdk/preview@0.3.0
  - @capsule-sdk/gce@0.2.0
  - @capsule-sdk/presets@0.1.2
  - @capsule-sdk/store-jsonl@0.2.0
  - @capsule-sdk/mock@0.1.2

## 0.1.1

### Patch Changes

- 9f060c1: Restrict published package files and add release provenance hardening.
- f8848c0: Add explicit public npm publish configuration and Changesets release infrastructure.
- Updated dependencies [5e2062e]
- Updated dependencies [bc2c86f]
- Updated dependencies [0501a7a]
- Updated dependencies [409969c]
- Updated dependencies [754f2da]
- Updated dependencies [71772ab]
- Updated dependencies [7967896]
- Updated dependencies [9f060c1]
- Updated dependencies [e1e89f1]
- Updated dependencies [f8848c0]
- Updated dependencies [68b5121]
- Updated dependencies [d3fe15c]
- Updated dependencies [0a3331f]
  - @capsule-sdk/azure@0.1.1
  - @capsule-sdk/cloud-run@0.1.1
  - @capsule-sdk/core@0.1.1
  - @capsule-sdk/cloudflare@0.1.1
  - @capsule-sdk/kubernetes@0.1.1
  - @capsule-sdk/docker@0.1.1
  - @capsule-sdk/lambda@0.1.1
  - @capsule-sdk/daytona@0.1.1
  - @capsule-sdk/e2b@0.1.1
  - @capsule-sdk/ec2@0.1.1
  - @capsule-sdk/ecs@0.1.1
  - @capsule-sdk/fly@0.1.1
  - @capsule-sdk/modal@0.1.1
  - @capsule-sdk/neon@0.1.1
  - @capsule-sdk/vercel@0.1.1
  - @capsule-sdk/store-jsonl@0.1.1
