# Deploy a database-backed API with Terraform

This root module creates three resources: a Neon branch from an existing parent, a writable endpoint on that branch, and a private Cloud Run service running the [preview app](../app). Terraform owns provisioning, updates, and cleanup. Capsule supplies the preview app and a read-only verifier. The verifier authenticates to the private Cloud Run service and checks that the serving revision is querying the expected Neon branch. Use Terraform's state and import workflow for interrupted infrastructure changes. Use separate resource names and state for the [SQLite recovery experiment](../README.md).

## Inspect the module locally

From the repository root, initialize the locked providers and validate the configuration. Initialization downloads provider plugins. Validation needs no cloud identity. The acceptance harness runs the locked provider binaries in a temporary directory with synthetic state, dummy credentials and refresh disabled. It inspects saved plans with `terraform show -json`. The baseline has no changes. Changing only the image digest must produce one in-place Cloud Run update and leave the Neon branch and endpoint unchanged. The test never applies a plan. Use Terraform 1.17.2 and Node.js 24 to reproduce CI.

```sh
preview=examples/resumable-preview
tfroot="$preview/terraform"
terraform -chdir="$tfroot" init -backend=false -lockfile=readonly
terraform -chdir="$tfroot" validate
(cd "$tfroot" && node verify-plan.mjs)
```

## Configure a test deployment

Use an existing disposable Neon project and **unprotected** parent with a least-privilege database login. Neon copies the databases and roles. Children of protected parents receive new role passwords, so the existing secret would fail authentication. Set `NEON_API_KEY` in the operator environment. [Neon branch passwords](https://neon.com/docs/guides/protected-branches) · [Neon Terraform provider](https://registry.terraform.io/providers/kislerdm/neon/0.18.0/docs)

In an existing Google test project:

- Build the [app](../app/Dockerfile) for Linux AMD64, push it to an accessible image repository, and record its digest.
- Put only that database role's password into a Secret Manager secret. Grant the runtime service account Secret Accessor on that secret. The module uses the secret name and a numeric version. Cloud Run injects the value at startup. The hostname comes from the new Neon endpoint.
- Enable Cloud Run and Secret Manager. Configure ADC for a deployer with permission to manage Cloud Run services and act as the runtime service account. Ensure the project's inherited invocation policy keeps the service private.
- For verification, use an identity with Cloud Run Invoker and credentials that can mint an ID token for the service URL, such as an attached or impersonated service account. [Cloud Run secrets](https://cloud.google.com/run/docs/configuring/services/secrets) · [Private service invocation](https://cloud.google.com/run/docs/authenticating/service-to-service)

Copy `terraform.tfvars.example` to `terraform.tfvars` in this directory. Replace the examples with your project, parent, image and secret reference. Keep the local state or select a trusted locking backend before the first apply. Terraform tracks the secret reference and resource IDs. Protect state, saved plans and backend credentials.

## Apply, verify and destroy

These commands contact your providers and can incur charges. From the repository root, with `preview` and `tfroot` set as above:

```sh
pnpm install --frozen-lockfile
pnpm --filter '@capsule-sdk/core' build
terraform -chdir="$tfroot" init -lockfile=readonly
terraform -chdir="$tfroot" plan -out=preview.tfplan
terraform -chdir="$tfroot" show preview.tfplan
terraform -chdir="$tfroot" apply preview.tfplan
terraform -chdir="$tfroot" output -json preview_health | node "$preview/verify-terraform.mjs"
```

The verifier succeeds only when the authenticated `/healthz` response reports the planned branch ID from PostgreSQL and the expected serving revision. It prints `url`, `branchId` and `revision`. The app requires a verified TLS connection in this deployment.

Run `terraform -chdir="$tfroot" plan -detailed-exitcode` again. An unchanged deployment returns zero. To roll out another app revision, change only the image digest and review the new plan. Expect an in-place service update and zero Neon changes. To remove the preview, run `terraform -chdir="$tfroot" destroy` and review the proposed three deletions.

If a provider accepted a create but Terraform lost the response, inspect remote resources and Terraform state before retrying. Import any confirmed orphan using the provider's documented ID, then inspect a fresh plan. The input secret, parent, image and service account are managed separately. [Neon branch import](https://registry.terraform.io/providers/kislerdm/neon/0.18.0/docs/resources/branch#import) · [Cloud Run service import](https://registry.terraform.io/providers/hashicorp/google/8.12.0/docs/resources/cloud_run_v2_service#import)
