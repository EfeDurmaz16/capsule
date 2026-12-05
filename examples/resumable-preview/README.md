# Resume a two-provider preview

Create a writable Neon branch and a private Cloud Run service that queries it. Keep the same configuration and state file across invocations. Apply prints the service URL only after an authenticated request has reached the expected revision and queried the expected branch.

[Deploy the same API with Terraform](terraform/README.md) when you want Terraform to manage the Neon branch, its endpoint and the Cloud Run service. The module supplies a Secret Manager reference and verifies the serving revision with the same SQL probe.

## See the infrastructure plan locally

From the repository root with Node 24+, run the checked-in [sample configuration](config.example.json) with placeholder project IDs. This command reads only local state and requires no credentials or provider setup.

```sh
preview=examples/resumable-preview
node "$preview/run.mjs" plan "$preview/config.example.json" "$(mktemp -d)/preview.sqlite"
```

With fresh state, the JSON output includes these operations:

```json
[
  { "resource": "neon", "action": "create" },
  { "resource": "service", "action": "create" }
]
```

## Prepare

Use Node 24+, pnpm 10.32.1, a disposable Neon parent with an existing database and least-privilege login, and a test Google Cloud project. Branching copies the parent's data and roles. The service revision contains the branch connection URI in its environment, visible to principals who can read the service configuration. Keep production credentials and data out of this experiment.

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm --filter '@capsule-sdk/neon...' --filter '@capsule-sdk/cloud-run...' build
export PREVIEW=examples/resumable-preview
```

Build the supplied app for Cloud Run and push it to your existing Artifact Registry repository. This step writes an image and can incur charges. Substitute a registry path you own.

```sh
export IMAGE_TAG=us-central1-docker.pkg.dev/your-google-project/previews/api:preview
docker buildx build --platform linux/amd64 --push -t "$IMAGE_TAG" "$PREVIEW/app"
docker buildx imagetools inspect "$IMAGE_TAG"
```

Set `NEON_API_KEY` for the target project. Enable the Cloud Run API, configure Application Default Credentials, and grant the deployer permission to manage services and operations, invoke the private service, read the image, and act as the configured runtime service account. The runtime needs no Google Cloud permissions to query Neon. Use a project whose IAM policy keeps invocation private.

For local use, `gcloud auth application-default login --impersonate-service-account=DEPLOYER_EMAIL` supports ID-token issuance with the IAM Credentials API enabled and Service Account Token Creator permission on that identity. A supported attached service account also works. Plain user ADC alone cannot mint the audience-specific invocation token. [Google ADC setup](https://cloud.google.com/docs/authentication/set-up-adc-local-dev-environment) · [Cloud Run service authentication](https://cloud.google.com/run/docs/authenticating/service-to-service)

Create `config.json` outside version control, substituting the pushed digest, runtime identity, Neon IDs and existing database/role. Include the numeric Google project number when Cloud Run returns canonical names containing that number.

Start from [config.example.json](config.example.json).

## Run

Use a private local directory for the state and its sibling lock database. Keep the same absolute path. Plan reads local state and lists targets and operations. Apply and destroy can create billable resources or delete them.

```sh
directory=$(mktemp -d)
state="$directory/preview.sqlite"
node "$PREVIEW/run.mjs" plan config.json "$state"
node "$PREVIEW/run.mjs" apply config.json "$state"
node "$PREVIEW/run.mjs" apply config.json "$state"
node "$PREVIEW/run.mjs" destroy config.json "$state"
```

The first successful apply returns `status: "applied"`, the provider resource IDs, and `health: {url, revision, branchId}`. The service URL requires an invoker identity. A subsequent apply verifies ownership and health again and reports `unchanged` without provisioning another resource. The database query reads `neon.branch_id`, a server-start setting populated by Neon compute. A missing setting or wrong revision fails the check. [Setting definition](https://github.com/neondatabase/neon/blob/fa504217c61bbcaf5c512d75830564541f917f8f/pgxn/neon/libpagestore.c#L1507-L1513) · [Compute configuration](https://github.com/neondatabase/neon/blob/fa504217c61bbcaf5c512d75830564541f917f8f/compute_tools/src/config.rs#L170-L172)

## Interruption and cleanup

- The state database commits a random owner and a create intent before each provider create. Repeat the same apply after interruption. It searches by the exact generated name, validates ownership, and records the immutable provider ID if the create succeeded.
- If a request might have reached the provider but the resource is absent, repeated apply only observes. The same outcome is possible after a crash between recording intent and sending the request. Inspect provider operations and accounting before retiring that state. Never start another state file to resolve an ambiguous create.
- Apply records the revision after its first successful health check. If both resources were created but the probe failed or was interrupted, rerun apply to verify them. Subsequent runs require the same revision even if a replacement serves the same branch. A state file from before this check records its revision on the next successful probe.
- The service has an owner label. The Neon branch uses the random name, project, parent, branch flags, and recorded ID. Other writers in those projects must be trusted. Destroy checks the service first, uses its current ETag, then checks and removes the owned branch. If deletion is still pending, repeat destroy and retain state until it reports `destroyed`.
- This experiment accepts one immutable config. It provides neither in-place updates nor cross-host coordination. Use a single durable local filesystem with working SQLite locks and fsync, and retain both state and lock file. Losing the state also loses the ownership record. Registry images, IAM roles and the Neon parent stay under the operator's control.

## Verify locally

After building the packages, run `pnpm --dir "$PREVIEW" test`. The process-crash acceptance uses Bun and PostgreSQL tools (`initdb`, `pg_ctl`, `psql`) on PATH. It calls the production CLI entry function in fresh processes, substitutes loopback provider endpoints and invoker credentials, and queries real PostgreSQL. The fixture kills separate apply processes after Neon and Cloud Run each accept a create, before either response arrives. It checks that a temporary Cloud Run 404 does not create another service, that the resumed preview serves the exact original revision from its own database branch, and that repeated cleanup leaves no owned resources. Run `bash "$PREVIEW/app/smoke.sh"` to test the container's health and database-failure responses with Docker. A managed-provider run requires the credentials and image above.

### Retain a failed preview for debugging

After applying, use `node run.mjs retain CONFIG.json STATE.sqlite` to record a
one-hour debug window. The returned `expiresAt` is Unix time in milliseconds.
Repeated calls preserve the original deadline. Reopen the same state with
`apply` during the window to reconcile creation and verify the serving revision.

Schedule `node run.mjs reap CONFIG.json STATE.sqlite` against durable state with
the original provider permissions. Run it periodically and retry failures.
Reap skips previews without a debug window and waits for its recorded deadline
before performing the same ownership-checked teardown as `destroy`. Use
`destroy` for immediate cleanup. An offline scheduler delays actual deletion.
The zero remaining count covers the owned service and branch tracked in this
journal. Provider billing and unrelated account resources are outside its scope.
