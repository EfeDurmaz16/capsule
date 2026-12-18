# @capsule-sdk/azure

## 0.2.0

### Minor Changes

- c7f63f3: Expose offline effective service deploy plans and read-only configuration checks for Azure Container Apps and Cloud Run.
- d4f0ec1: Truthful ARM deletes and bounded HTTP for the Azure Container Apps adapter.

  - `service.delete` treats ARM 202 as accepted, not deleted. It polls Azure-AsyncOperation or Location (same ARM origin only) or reads the resource until 404, within `operationDeadlineMs` (default 300000), and throws `PendingOperationError` when the deadline expires or an error when the operation ended Failed or Canceled.
  - Generated-job cleanup after a failed start uses the same observation; a pending cleanup throws `PartialEffectsError` and a failed one `CleanupFailureError`, both with a `PartialEffects` record.
  - Full ARM ids must be in the configured subscription and resource group; they are no longer trimmed to a name and re-addressed.
  - `healthcheck` is rejected and `service.healthcheck` is declared `unsupported`, because the template writes no probes.
  - Requests check status before parsing JSON, read bounded bodies (`maxResponseBytes`), and time out after `requestTimeoutMs`. A timed-out mutation is `UnknownOutcomeError`. The client exposes `send()` with status and polling headers.

- 316dcc4: Publish typed service deploy config parsers and JSON Schema for Cloud Run and Azure Container Apps. Discover a schema with `capsule service schema --adapter <name> --json` and deploy a valid file with `capsule service deploy --config-file <file> --adapter <name>`.

### Patch Changes

- 807405a: Record the packaged adapter version in operation receipts after Changesets increments a release.
- 276d42e: Preserve explicitly private secondary TCP ports when deploying an Azure Container App. Capsule sends internal ARM port mappings and rejects unsupported private mappings before calling ARM. The primary port and secondary ports without `public: false` keep their existing behavior.
- b14410b: Credential-shaped tokens (Bearer values, provider key prefixes, JWTs) are now redacted from Capsule-observed logs, receipts, and errors on every redaction profile, not only under `redactionProfile: "strict"`; matching is case-insensitive to stay consistent with `verifyReceipt`. The strict profile still adds the broad long-token catch-all. `capsule doctor` now reports Node versions below 22 as unsupported, matching the declared engines floor. The Azure Container Apps adapter reads HTTP status from the provider error classification as a fallback when detecting missing jobs.
- aa604d6: License metadata unified to MIT across every package, matching the repository LICENSE and README; each package now ships the LICENSE text in its tarball. The dead `packages/core/src/domains/` re-export barrel was removed (it was never exported or built).
- 951af73: Adopt the provider error taxonomy across every adapter. Core adds `classifySdkError`, `asProviderError`, and `callProvider` so SDK-based adapters normalize provider error shapes (status codes, error names/codes) into the shared retryable/rate-limit/auth/validation categories. The docker, kubernetes, lambda, ec2, ecs, e2b, daytona, modal, and mock adapters now attach `cause.providerError` on failures instead of throwing raw errors, so callers get the same typed categories the six HTTP adapters already emitted. Docker classifies conservatively from CLI exit codes and stderr signals. Each adapter contract test now exercises the shared failure-scenario harness with a real scenario, and the Azure Container Apps client gains explicit classification tests.
- Updated dependencies [e1f022d]
- Updated dependencies [fc02fac]
- Updated dependencies [72d873a]
- Updated dependencies [fbae6f0]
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
- Updated dependencies [b14410b]
- Updated dependencies [d15cbb5]
- Updated dependencies [979a67d]
- Updated dependencies [f82ce34]
- Updated dependencies [fb7d0c4]
- Updated dependencies [aa604d6]
- Updated dependencies [78f0b9a]
- Updated dependencies [9c9340d]
- Updated dependencies [9ed60f4]
- Updated dependencies [2856feb]
- Updated dependencies [8a5abed]
- Updated dependencies [467b824]
- Updated dependencies [951af73]
- Updated dependencies [a3f6311]
- Updated dependencies [0492e0e]
- Updated dependencies [99f9da8]
- Updated dependencies [1bd378e]
- Updated dependencies [2dc1196]
- Updated dependencies [0e0d6da]
- Updated dependencies [575c614]
- Updated dependencies [f78c06f]
- Updated dependencies [d561f4c]
  - @capsule-sdk/core@0.2.0

## 0.1.1

### Patch Changes

- 5e2062e: Add Azure Container Apps job status, job cancellation, service status, and service deletion support.
- 9f060c1: Restrict published package files and add release provenance hardening.
- f8848c0: Add explicit public npm publish configuration and Changesets release infrastructure.
- Updated dependencies [0501a7a]
- Updated dependencies [7967896]
- Updated dependencies [9f060c1]
- Updated dependencies [e1e89f1]
- Updated dependencies [f8848c0]
- Updated dependencies [68b5121]
- Updated dependencies [d3fe15c]
  - @capsule-sdk/core@0.1.1
