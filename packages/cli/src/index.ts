#!/usr/bin/env node
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { createPublicKey, verify as verifySignature } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Capsule,
  JobLeases,
  capabilityDiff,
  consentApprovals,
  defaultLeaseDir,
  withJobLease,
  capabilityModelDocsUrl,
  classifyProviderService,
  evaluatePolicy,
  explainPolicy,
  explainSupportLevel,
  getProviderSelectionRecipe,
  isProviderSelectionRecipeId,
  providerCompatibilityScore,
  rankProvidersByRecipe,
  redactSensitiveText,
  uniqueCapabilityPaths,
  unsupportedCapabilitySafeRetryGuidance,
  verifyReceipt,
  type CapabilityDiffEntry,
  type CapabilityMap,
  type CapabilityPath,
  type CapsuleAdapter,
  type CapsuleApprovalResourceScope,
  type CapsuleDomain,
  type CapsulePolicy,
  type CapsuleReceipt,
  type ClassifyProviderServiceResult,
  type GcResult,
  type CreateDatabaseBranchSpec,
  type CreatePreviewSpec,
  type DeployEdgeSpec,
  type DeployServiceSpec,
  type PolicyInput,
  type ReceiptVerifier,
  type PreviewEnvironment,
  type ProviderSelectionRecipe,
  type ProviderSelectionRecipeId,
  type ProviderSelectionResult,
  type ProviderCompatibilityScore,
  type RunJobSpec,
  type SupportLevelExplanation
} from "@capsule-sdk/core";
import {
  mockCloudRun,
  mockCloudflare,
  mockDaytona,
  mockE2B,
  mockEC2,
  mockECS,
  mockKubernetes,
  mockLambda,
  mockModal,
  mockNeon,
  mockVercel
} from "@capsule-sdk/mock";
import {
  cleanupPreviewEnvironment,
  createPreviewDryRunReceiptBundle,
  createPreviewGraph,
  PreviewCreationError,
  previewCleanupPlanSchema,
  type PreviewCleanupPlan,
  type PreviewCleanupDisposition,
  type PreviewResidualEffect,
  type PreviewDryRunReceiptBundle,
  type PreviewPlan,
  type PreviewResourceKind,
  type PreviewResourceRecord
} from "@capsule-sdk/preview";
import type { CloudRunServiceProviderOptions } from "@capsule-sdk/cloud-run";
import type { DockerSandboxConfig } from "@capsule-sdk/docker";
import type { E2BSandboxConfig } from "@capsule-sdk/e2b";
import { presetCatalog, type PresetCatalogEntry } from "@capsule-sdk/presets";
import { jsonlReceiptStore } from "@capsule-sdk/store-jsonl";
import {
  canonicalAdapterName,
  cliAdapterAliases,
  cloudAdapterTargets,
  dockerAvailableLazy,
  isProviderAdapterName,
  loadProviderAdapter,
  providerAdapterNames,
  serviceDeployProfile,
  serviceDeployProfileAdapters
} from "./adapters.js";
import { commandSpecs, globalOptionSpecs, helpText, isEdgeLogs, isEdgeSchema, optionSpecs, parseCommandLine } from "./commands.js";
import {
  CliError,
  confirm,
  exitCodes,
  invalidConfig,
  printable,
  renderError,
  resolveModes,
  toCliError,
  usageError,
  type ModeFlags,
  type Modes
} from "./contract.js";
import { emulationCatalog, emulationModes, isEmulationProvider } from "./emulate-catalog.js";

function cloudRunSecretEnvironment(values: string[] | undefined): CloudRunServiceProviderOptions | undefined {
  if (!values?.length) return undefined;
  const references = new Map<string, { secret: string; version: string }>();
  for (const value of values) {
    const assignment = value.indexOf("=");
    const separator = value.lastIndexOf(":");
    if (assignment <= 0 || separator <= assignment + 1 || separator === value.length - 1) {
      throw usageError("--secret-env expects NAME=SECRET:VERSION, with a Secret Manager identifier and version.", "invalid_arguments");
    }
    const name = value.slice(0, assignment);
    if (references.has(name)) throw usageError("--secret-env cannot repeat an environment name.", "invalid_arguments");
    references.set(name, { secret: value.slice(assignment + 1, separator), version: value.slice(separator + 1) });
  }
  return { secretEnv: Object.fromEntries(references) };
}

interface ParsedArgs {
  command?: string;
  image?: string;
  adapter?: string;
  leftAdapter?: string;
  rightAdapter?: string;
  provider?: string;
  recipe?: string;
  capability?: string;
  policyFile?: string;
  specFile?: string;
  configFile?: string;
  cleanupFile?: string;
  domains?: string[];
  outDir?: string;
  receiptFile?: string;
  since?: string;
  until?: string;
  id?: string;
  deadlineMs?: number;
  limit?: number;
  project?: string;
  name?: string;
  parent?: string;
  branchId?: string;
  database?: string;
  role?: string;
  entrypoint?: string;
  compatibilityDate?: string;
  workersDevSubdomain?: string;
  zoneId?: string;
  routes?: string[];
  secretEnv?: string[];
  projectId?: string;
  location?: string;
  mode?: string;
  projectName?: string;
  target?: string;
  namespace?: string;
  context?: string;
  kubeconfig?: string;
  region?: string;
  functionName?: string;
  subscriptionId?: string;
  resourceGroup?: string;
  environmentId?: string;
  cluster?: string;
  taskDefinition?: string;
  containerName?: string;
  subnets?: string[];
  securityGroups?: string[];
  subnetId?: string;
  imageId?: string;
  instanceType?: string;
  apiUrl?: string;
  appName?: string;
  port?: number;
  force?: boolean;
  hardDelete?: boolean;
  explain?: boolean;
  json?: boolean;
  requireSignature?: boolean;
  publicKey?: string;
  allowUnverifiedSignatures?: boolean;
  dryRun?: boolean;
  reason?: string;
  // Where `adapter` came from. Omitted means the --adapter flag (or no selection at all).
  adapterSource?: AdapterSelectionSource;
  // Where `policyFile` came from. Omitted means the --policy-file flag.
  policyFileSource?: "flag" | "config";
  help?: boolean;
  version?: boolean;
  noColor?: boolean;
  nonInteractive?: boolean;
  debug?: boolean;
  yes?: boolean;
  // Positionals before --, without the command name; the action comes first where a command has actions.
  positionals?: string[];
  // Everything after --: the command a container runs. Only run, sandbox and job run accept it.
  passthrough?: string[];
  // positionals then passthrough, in order.
  rest: string[];
}

type AdapterSelectionSource = "flag" | "config" | "preview";

const adapterSelectionSourceLabels: Record<AdapterSelectionSource, string> = {
  flag: "--adapter",
  config: "capsule.config.json",
  preview: "preview config"
};

interface CredentialRequirement {
  provider: string;
  requiredAll?: string[];
  requiredAny?: string[];
  aliases?: Record<string, string[]>;
  notes?: string[];
}

interface ProviderCredentialDiagnostic {
  provider: string;
  status: "configured" | "missing";
  configuredEnv: string[];
  missingEnv: string[];
  requiredEnv: string[];
  notes: string[];
}

interface DoctorCheck {
  check: string;
  status: "ok" | "missing" | "unsupported" | "invalid" | "absent";
  details: string;
}

interface DoctorReport {
  adapter: string;
  ready: boolean;
  blockers: string[];
  node: {
    version: string;
    requirement: string;
    supported: boolean;
  };
  docker: "available" | "unavailable";
  config: { path: string; status: "absent" | "ok" | "invalid"; message?: string };
  checks: DoctorCheck[];
  providers: ProviderCredentialDiagnostic[];
}

interface LiveTestPlan {
  provider: string;
  testPath: string;
  requiredEnv: string[];
  optionalEnv: string[];
  aliases?: Record<string, string[]>;
  costRisk: "none" | "read-only" | "billable";
  costAcknowledgementEnv?: string;
  maxResourceCount?: number;
  maxResourceCountEnv?: string;
  safeCommands: string[];
  notes: string[];
  quarantine?: LiveTestQuarantine;
}

interface LiveTestQuarantine {
  reason: string;
  lastObservedFailure: string;
  owner: string;
  revalidationCommand: string;
}

interface ProviderCapabilityComparison {
  left: {
    provider: string;
    compatibility: ProviderCompatibilityScore;
  };
  right: {
    provider: string;
    compatibility: ProviderCompatibilityScore;
  };
  diff: CapabilityDiffEntry[];
}

interface CapabilityReport {
  adapter: string;
  capabilities: CapabilityMap;
  entries: SupportLevelExplanation[];
}

interface PolicyExplainReport {
  adapter: string;
  capabilityPath: CapabilityPath;
  supportLevel: string;
  policy: ReturnType<typeof explainPolicy>;
}

interface ReceiptVerifyReport {
  store: {
    path: string;
    readable: boolean;
    receiptCount: number;
    error?: string;
  };
  summary: {
    valid: boolean;
    checked: number;
    failed: number;
  };
  notes: string[];
  receipts: Array<
    ReturnType<typeof verifyReceipt> & {
      id?: string;
      type?: string;
      capabilityPath?: string;
      notes?: string[];
    }
  >;
}

interface PreviewConfigResource<TSpec> {
  adapter: string;
  options?: Record<string, unknown>;
  spec: TSpec;
}

interface PreviewConfigFile {
  name: string;
  source?: CreatePreviewSpec["source"];
  ttlMs?: number;
  requireRealProviders?: boolean;
  allowMockProviders?: boolean;
  labels?: Record<string, string>;
  databases?: Array<PreviewConfigResource<CreateDatabaseBranchSpec>>;
  services?: Array<PreviewConfigResource<DeployServiceSpec>>;
  edges?: Array<PreviewConfigResource<DeployEdgeSpec>>;
  jobs?: Array<PreviewConfigResource<RunJobSpec>>;
}

interface SerializedPreviewCleanupAction {
  actionId?: string;
  cleanupOrder?: number;
  kind: PreviewResourceKind;
  adapter: string;
  options?: Record<string, unknown>;
  capabilityPath: CapabilityPath;
  spec: Record<string, unknown>;
  idempotencyKey?: string;
  reversible?: true;
}

interface SerializedPreviewResourceRecord {
  /** Graph-local resource reference from @capsule-sdk/preview; the join key to its cleanup action. */
  ref?: string;
  type: string;
  kind: PreviewResourceKind;
  id: string;
  provider: string;
  name?: string;
  url?: string;
  status?: string;
  receipt?: CapsuleReceipt;
  cleanupActionId?: string;
  cleanupOrder?: number;
  cleanup?: SerializedPreviewCleanupAction;
  cleanupDisposition?: PreviewCleanupDisposition;
  /** Set when a failed create step may have left this resource behind (see @capsule-sdk/preview). */
  residual?: PreviewResidualEffect;
}

interface PreviewCleanupPlanFile {
  schema: typeof previewCleanupPlanFileSchema | typeof legacyPreviewCleanupPlanFileSchema;
  id: string;
  previewId: string;
  createdAt: string;
  cleanupOrder: "reverse-create-order";
  cleanupActionCount: number;
  unsupportedCleanupCount: number;
  actions: PreviewCleanupPlan["actions"];
  preview: PreviewEnvironment;
  resources: SerializedPreviewResourceRecord[];
}

interface PreviewCreateReport {
  preview: PreviewEnvironment;
  resources: SerializedPreviewResourceRecord[];
  receipts: CapsuleReceipt[];
  cleanupPlan: {
    schema: PreviewCleanupPlanFile["schema"];
    id: string;
    previewId: string;
    cleanupOrder: PreviewCleanupPlanFile["cleanupOrder"];
    path?: string;
    resourceCount: number;
    cleanupActionCount: number;
    unsupportedCleanupCount: number;
  };
}

interface PreviewDestroyReport {
  previewId: string;
  status: "cleaned" | "unsupported" | "partial";
  summary: {
    cleaned: number;
    partial: number;
    failed: number;
    unsupported: number;
    leaked: number;
  };
  dispositions: Array<{
    resource: SerializedPreviewResourceRecord;
    disposition: PreviewCleanupDisposition;
    receipt?: CapsuleReceipt;
    error?: string;
    notes?: string[];
  }>;
  receipts: CapsuleReceipt[];
  receipt: CapsuleReceipt;
}

interface ProviderSelectionReport {
  recipe: ProviderSelectionRecipe;
  results: ProviderSelectionResult[];
}

interface ProviderVerificationEntry {
  provider: string;
  status: "passed" | "ready" | "missing" | "unavailable" | "quarantined" | "blocked";
  liveTestEnabled: boolean;
  configuredEnv: string[];
  missingEnv: string[];
  requiredEnv: string[];
  testPath?: string;
  safeCommands: string[];
  notes: string[];
  quarantine?: LiveTestQuarantine;
  quarantineRevalidationEnv?: string;
  missingCiOptInEnv?: string[];
  ciOptInEnv?: string;
  ciOptInLabel?: string;
  ciUntrustedFork?: boolean;
}

interface ProviderVerificationReport {
  providers: ProviderVerificationEntry[];
}

interface LiveEnvironmentValidationEntry {
  provider: string;
  status: "ready" | "blocked" | "quarantined";
  liveTestEnabled: boolean;
  costRisk: LiveTestPlan["costRisk"];
  costAcknowledged: boolean;
  resourceLimit?: {
    env: string;
    required: number;
    configured?: number;
    satisfied: boolean;
  };
  configuredEnv: string[];
  missingEnv: string[];
  missingCostEnv: string[];
  missingResourceLimitEnv: string[];
  requiredEnv: string[];
  testPath: string;
  safeCommands: string[];
  notes: string[];
  quarantine?: LiveTestQuarantine;
  quarantineRevalidationEnv?: string;
  missingCiOptInEnv?: string[];
  ciOptInEnv?: string;
  ciOptInLabel?: string;
  ciUntrustedFork?: boolean;
}

interface LiveEnvironmentValidationReport {
  providers: LiveEnvironmentValidationEntry[];
}

interface AdapterScaffoldFile {
  path: string;
  content: string;
}

interface AdapterScaffoldPlan {
  provider: string;
  packageName: string;
  factoryName: string;
  packageDir: string;
  domains: AdapterScaffoldDomain[];
  files: AdapterScaffoldFile[];
}

interface ProjectInitFile {
  path: string;
  content: string;
}

interface ProjectInitPlan {
  adapter: string;
  outDir: string;
  files: ProjectInitFile[];
  installHint: string;
  notes: string[];
}

type ExampleCredentialMode = "mock" | "no-provider" | "local-docker";

interface RunnableExample {
  id: string;
  packageName: string;
  directory: string;
  command: string[];
  credentialMode: ExampleCredentialMode;
  runnableWithoutCredentials: boolean;
  notes: string[];
}

interface ExamplesReport {
  examples: RunnableExample[];
}

interface ExampleRunnerOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

interface ExampleRunnerResult {
  status: number | null;
  stdout?: string;
  stderr?: string;
  error?: unknown;
}

interface RunExampleReport {
  status: "planned" | "passed" | "failed";
  example: RunnableExample;
  command: string[];
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  error?: string;
}

type AdapterScaffoldDomain = Extract<CapsuleDomain, "sandbox" | "job" | "service" | "edge" | "database" | "preview" | "machine">;

const adapterScaffoldDomains = ["sandbox", "job", "service", "edge", "database", "preview", "machine"] as const satisfies readonly AdapterScaffoldDomain[];
const liveTestMaxResourcesEnv = "CAPSULE_LIVE_TEST_MAX_RESOURCES";
const liveTestFlakyRevalidationEnv = "CAPSULE_LIVE_TEST_REVALIDATE_FLAKY";
const liveTestCiOptInEnv = "CAPSULE_LIVE_TEST_CI_OPT_IN";
const liveTestCiUntrustedForkEnv = "CAPSULE_LIVE_TEST_UNTRUSTED_FORK";
const liveTestCiLabel = "capsule:live-tests";
const previewCleanupPlanFileSchema = "capsule.cli.preview-cleanup-file.v1" as const;
const legacyPreviewCleanupPlanFileSchema = "capsule.preview.cleanup.v1" as const;
const mockAdapterFactories: Record<string, () => CapsuleAdapter> = {
  "mock-e2b": mockE2B,
  "mock-daytona": mockDaytona,
  "mock-modal": mockModal,
  "mock-cloud-run": mockCloudRun,
  "mock-vercel": mockVercel,
  "mock-cloudflare": mockCloudflare,
  "mock-neon": mockNeon,
  "mock-lambda": mockLambda,
  "mock-ecs": mockECS,
  "mock-kubernetes": mockKubernetes,
  "mock-ec2": mockEC2
};

const credentialRequirements: CredentialRequirement[] = [
  { provider: "e2b", requiredAll: ["E2B_API_KEY"] },
  { provider: "daytona", requiredAll: ["DAYTONA_API_KEY"] },
  { provider: "modal", requiredAll: ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"], notes: ["MODAL_ENVIRONMENT is optional."] },
  {
    provider: "neon",
    requiredAll: ["NEON_API_KEY"],
    aliases: { NEON_PROJECT_ID: ["CAPSULE_POSTGRES_PROJECT_ID"] },
    notes: ["NEON_PROJECT_ID, or project-scoped alias CAPSULE_POSTGRES_PROJECT_ID, is required for Neon live branch tests."]
  },
  {
    provider: "cloudflare",
    requiredAll: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
    aliases: {
      CLOUDFLARE_API_TOKEN: ["CAPSULE_WORKER_API_TOKEN", "CLOUDFLARE_WORKERS_FREE_API_TOKEN"],
      CLOUDFLARE_ACCOUNT_ID: ["CAPSULE_WORKER_ACCOUNT_ID", "CLOUDFLARE_WORKERS_FREE_ACCOUNT_ID"]
    },
    notes: ["CLOUDFLARE_ZONE_ID is required only for route creation."]
  },
  { provider: "vercel", requiredAll: ["VERCEL_TOKEN"], notes: ["VERCEL_TEAM_ID or slug-style scoping is optional."] },
  {
    provider: "cloud-run",
    requiredAny: ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_OAUTH_ACCESS_TOKEN"],
    notes: ["Cloud Run can also use Application Default Credentials from gcloud auth application-default login or an attached service account."]
  },
  {
    provider: "kubernetes",
    requiredAny: ["KUBECONFIG"],
    notes: ["Kubernetes can also use the default kubeconfig path or in-cluster configuration."]
  },
  {
    provider: "aws",
    requiredAny: ["AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_WEB_IDENTITY_TOKEN_FILE"],
    notes: ["Lambda, ECS/Fargate, and EC2 use the AWS SDK default credential chain."]
  },
  { provider: "fly", requiredAll: ["FLY_API_TOKEN"], notes: ["FLY_APP_NAME is required for Fly Machines calls unless passed through CLI options."] },
  {
    provider: "azure-container-apps",
    requiredAll: ["AZURE_ACCESS_TOKEN", "AZURE_SUBSCRIPTION_ID", "AZURE_RESOURCE_GROUP", "AZURE_LOCATION", "AZURE_CONTAINERAPPS_ENVIRONMENT_ID"]
  }
];

const comparableProviders = providerAdapterNames;

const completionCommands = Object.keys(commandSpecs);
const completionOptions = [...Object.keys(optionSpecs), ...Object.keys(globalOptionSpecs)].sort().map((name) => `--${name}`);

const completionProviders = [...comparableProviders, ...Object.keys(mockAdapterFactories)].sort();
const completionAdapters = [...completionProviders, ...cliAdapterAliases].sort();
const completionComparableProviders = [...comparableProviders, ...cliAdapterAliases].sort();
const completionRecipes = ["sandbox", "agent-code-execution", "preview-web-db", "edge-web", "service-api", "machine"] as const;
const completionShells = ["bash", "zsh", "fish"] as const;

type ShellCompletionTarget = (typeof completionShells)[number];

const liveTestPlans: LiveTestPlan[] = [
  {
    provider: "e2b",
    testPath: "packages/e2b/src/e2b.live.test.ts",
    requiredEnv: ["CAPSULE_LIVE_TESTS", "E2B_API_KEY"],
    optionalEnv: [],
    costRisk: "billable",
    costAcknowledgementEnv: "CAPSULE_LIVE_TEST_COST_ACK",
    safeCommands: ["CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/e2b/src/e2b.live.test.ts"],
    notes: ["Creates a sandbox, exercises exec and file operations, then destroys the sandbox."]
  },
  {
    provider: "daytona",
    testPath: "packages/daytona/src/daytona.live.test.ts",
    requiredEnv: ["CAPSULE_LIVE_TESTS", "DAYTONA_API_KEY"],
    optionalEnv: [],
    costRisk: "billable",
    costAcknowledgementEnv: "CAPSULE_LIVE_TEST_COST_ACK",
    safeCommands: ["CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/daytona/src/daytona.live.test.ts"],
    notes: ["Creates an ephemeral sandbox with auto-stop configured and destroys it in finally."]
  },
  {
    provider: "modal",
    testPath: "packages/modal/src/modal.live.test.ts",
    requiredEnv: ["CAPSULE_LIVE_TESTS", "MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"],
    optionalEnv: ["MODAL_APP_NAME", "MODAL_IMAGE", "MODAL_ENVIRONMENT"],
    costRisk: "billable",
    costAcknowledgementEnv: "CAPSULE_LIVE_TEST_COST_ACK",
    safeCommands: ["CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/modal/src/modal.live.test.ts"],
    notes: ["Creates a Modal sandbox, exercises exec and file operations, then destroys the sandbox."]
  },
  {
    provider: "cloud-run",
    testPath: "packages/cloud-run/src/cloud-run.live.test.ts",
    requiredEnv: ["CAPSULE_LIVE_TESTS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_RUN_LOCATION", "GOOGLE_OAUTH_ACCESS_TOKEN", "CAPSULE_CLOUD_RUN_SERVICE_ID"],
    optionalEnv: ["CAPSULE_CLOUD_RUN_JOB_IMAGE"],
    costRisk: "read-only",
    safeCommands: ["CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/cloud-run/src/cloud-run.live.test.ts"],
    notes: [
      "Reads an existing Cloud Run service status; no resource is created.",
      "An optional billable job test runs only with CAPSULE_CLOUD_RUN_JOB_IMAGE, CAPSULE_LIVE_TEST_COST_ACK=1 and CAPSULE_LIVE_TEST_MAX_RESOURCES; its Job resource persists, TTL-labeled for the cleanup sweep. The live workflow does not map this variable."
    ]
  },
  {
    provider: "cloudflare",
    testPath: "packages/cloudflare/src/cloudflare.live.test.ts",
    requiredEnv: [
      "CAPSULE_LIVE_TESTS",
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "CAPSULE_CLOUDFLARE_WORKER_NAME",
      "CAPSULE_CLOUDFLARE_LIVE_CREATE_VERSION"
    ],
    optionalEnv: ["CLOUDFLARE_COMPATIBILITY_DATE", "CAPSULE_CLOUDFLARE_LIVE_DEPLOY", "CAPSULE_CLOUDFLARE_LIVE_ROLLBACK"],
    costRisk: "billable",
    costAcknowledgementEnv: "CAPSULE_LIVE_TEST_COST_ACK",
    aliases: {
      CLOUDFLARE_API_TOKEN: ["CAPSULE_WORKER_API_TOKEN", "CLOUDFLARE_WORKERS_FREE_API_TOKEN"],
      CLOUDFLARE_ACCOUNT_ID: ["CAPSULE_WORKER_ACCOUNT_ID", "CLOUDFLARE_WORKERS_FREE_ACCOUNT_ID"]
    },
    safeCommands: [
      'CLOUDFLARE_API_TOKEN="${CLOUDFLARE_API_TOKEN:-$CAPSULE_WORKER_API_TOKEN}" CLOUDFLARE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-$CAPSULE_WORKER_ACCOUNT_ID}" CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/cloudflare/src/cloudflare.live.test.ts'
    ],
    notes: [
      "Creates an unreleased Worker version. Project-scoped Worker aliases can satisfy the Cloudflare token and account env vars.",
      "Optional deploy and rollback tests update the named Worker and run only with CAPSULE_CLOUDFLARE_LIVE_DEPLOY or CAPSULE_CLOUDFLARE_LIVE_ROLLBACK set; the live workflow does not map either flag."
    ]
  },
  {
    provider: "vercel",
    testPath: "packages/vercel/src/vercel.live.test.ts",
    requiredEnv: ["CAPSULE_LIVE_TESTS", "VERCEL_TOKEN", "CAPSULE_VERCEL_DEPLOYMENT_ID"],
    optionalEnv: ["VERCEL_TEAM_ID", "VERCEL_TEAM_SLUG", "VERCEL_PROJECT_ID"],
    costRisk: "read-only",
    safeCommands: ["CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/vercel/src/vercel.live.test.ts"],
    notes: ["Reads an existing Vercel deployment status; no resource is created."]
  },
  {
    provider: "neon",
    testPath: "packages/neon/src/neon.live.test.ts",
    requiredEnv: ["CAPSULE_LIVE_TESTS", "NEON_API_KEY", "NEON_PROJECT_ID"],
    optionalEnv: ["NEON_PARENT_BRANCH_ID", "NEON_DATABASE", "NEON_ROLE", "NEON_POOLED"],
    costRisk: "billable",
    costAcknowledgementEnv: "CAPSULE_LIVE_TEST_COST_ACK",
    aliases: {
      NEON_PROJECT_ID: ["CAPSULE_POSTGRES_PROJECT_ID"]
    },
    safeCommands: [
      'NEON_PROJECT_ID="${NEON_PROJECT_ID:-$CAPSULE_POSTGRES_PROJECT_ID}" CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/neon/src/neon.live.test.ts'
    ],
    notes: ["Creates a Neon branch and hard-deletes it in finally. Project-scoped Postgres aliases can satisfy NEON_PROJECT_ID."]
  },
  {
    provider: "kubernetes",
    testPath: "packages/kubernetes/src/kubernetes.live.test.ts",
    requiredEnv: ["CAPSULE_LIVE_TESTS", "CAPSULE_KUBERNETES_NAMESPACE"],
    optionalEnv: ["KUBECONFIG", "KUBECONFIG_CONTEXT", "CAPSULE_KUBERNETES_IMAGE"],
    costRisk: "billable",
    costAcknowledgementEnv: "CAPSULE_LIVE_TEST_COST_ACK",
    safeCommands: ["CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/kubernetes/src/kubernetes.live.test.ts"],
    notes: ["Creates a Kubernetes Job and best-effort cancels it in finally."]
  },
  {
    provider: "lambda",
    testPath: "packages/lambda/src/lambda.live.test.ts",
    requiredEnv: ["CAPSULE_LIVE_TESTS", "AWS_REGION", "CAPSULE_LAMBDA_FUNCTION_NAME"],
    optionalEnv: ["AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_WEB_IDENTITY_TOKEN_FILE"],
    costRisk: "billable",
    costAcknowledgementEnv: "CAPSULE_LIVE_TEST_COST_ACK",
    safeCommands: ["CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/lambda/src/lambda.live.test.ts"],
    notes: ["Uses the AWS SDK default credential chain and invokes an existing Lambda function."]
  },
  {
    provider: "fly",
    testPath: "packages/fly/src/fly.live.test.ts",
    requiredEnv: ["CAPSULE_LIVE_TESTS", "FLY_API_TOKEN", "FLY_APP_NAME", "CAPSULE_FLY_IMAGE"],
    optionalEnv: ["FLY_REGION", "CAPSULE_FLY_MEMORY_MB", "CAPSULE_FLY_CPUS"],
    costRisk: "billable",
    costAcknowledgementEnv: "CAPSULE_LIVE_TEST_COST_ACK",
    safeCommands: ["CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/fly/src/fly.live.test.ts"],
    notes: ["Creates a Fly Machine and destroys it in finally."]
  },
  {
    provider: "azure-container-apps",
    testPath: "packages/azure/src/azure-container-apps.live.test.ts",
    requiredEnv: [
      "CAPSULE_LIVE_TESTS",
      "AZURE_ACCESS_TOKEN",
      "AZURE_SUBSCRIPTION_ID",
      "AZURE_RESOURCE_GROUP",
      "AZURE_LOCATION",
      "AZURE_CONTAINERAPPS_ENVIRONMENT_ID",
      "CAPSULE_AZURE_CONTAINER_IMAGE"
    ],
    optionalEnv: ["CAPSULE_AZURE_CONTAINER_PORT"],
    costRisk: "billable",
    costAcknowledgementEnv: "CAPSULE_LIVE_TEST_COST_ACK",
    safeCommands: ["CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/azure/src/azure-container-apps.live.test.ts"],
    notes: ["Deploys an Azure Container App service and deletes it in finally."]
  }
];

// Strict: unknown commands, actions and options, options a command does not read, and stray arguments
// are usage errors (exit 2) before any config is read or any provider is created. See commands.ts.
export function parse(argv: string[]): ParsedArgs {
  return parseCommandLine(argv) as unknown as ParsedArgs;
}

function credentialDiagnostic(requirement: CredentialRequirement, env: NodeJS.ProcessEnv): ProviderCredentialDiagnostic {
  const all = requirement.requiredAll ?? [];
  const any = requirement.requiredAny ?? [];
  const configuredAll = all.flatMap((name) => configuredCredentialNames(name, requirement.aliases, env));
  const missingAll = all.filter((name) => configuredCredentialNames(name, requirement.aliases, env).length === 0);
  const configuredAny = any.flatMap((name) => configuredCredentialNames(name, requirement.aliases, env));
  const hasRequiredAny = any.length === 0 || configuredAny.length > 0;
  return {
    provider: requirement.provider,
    status: missingAll.length === 0 && hasRequiredAny ? "configured" : "missing",
    configuredEnv: [...configuredAll, ...configuredAny],
    missingEnv: [...missingAll, ...(hasRequiredAny ? [] : any)],
    requiredEnv: [...all, ...any].flatMap((name) => [name, ...(requirement.aliases?.[name] ?? [])]),
    notes: requirement.notes ?? []
  };
}

function configuredCredentialNames(name: string, aliases: Record<string, string[]> | undefined, env: NodeJS.ProcessEnv): string[] {
  return [name, ...(aliases?.[name] ?? [])].filter((candidate) => Boolean(env[candidate]));
}

export function providerCredentialDiagnostics(env: NodeJS.ProcessEnv = process.env, adapter?: string): ProviderCredentialDiagnostic[] {
  return credentialRequirements
    .filter(
      (requirement) =>
        !adapter ||
        requirement.provider === adapter ||
        (adapter === "lambda" || adapter === "ecs" || adapter === "ec2" ? requirement.provider === "aws" : false)
    )
    .map((requirement) => credentialDiagnostic(requirement, env));
}

const minimumNodeRequirement = ">=22";

async function readJsonFile(path: string): Promise<{ name?: string; scripts?: Record<string, string> } | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as { name?: string; scripts?: Record<string, string> };
  } catch {
    return undefined;
  }
}

// A file the user wrote is input, not a Capsule bug: a parse failure is invalid_config (exit 2), never the
// SyntaxError that toCliError treats as an internal error.
function parseJsonText(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw invalidConfig(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function assertJsonObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidConfig(`${label} must contain a JSON object.`);
  }
  return value as Record<string, unknown>;
}

async function readJsonObjectFile<T>(path: string | undefined, fallback: T): Promise<T> {
  if (!path) {
    return fallback;
  }
  return assertJsonObject(parseJsonText(await readFile(path, "utf8"), path), path) as T;
}

function nodeVersionSupported(version: string): boolean {
  const [major = 0] = version
    .replace(/^v/, "")
    .split(".")
    .map((part) => Number(part));
  return major >= 22;
}

// Checks the machine Capsule runs on, never Capsule's own repository: Node, the selected adapter's
// prerequisites (Docker for docker, credentials for cloud adapters), and capsule.config.json when present.
// Ready means the selected adapter can be used now. Credential values are never read into the report.
export async function createDoctorReport(
  options: { env?: NodeJS.ProcessEnv; adapter?: string; provider?: string; config?: string; cwd?: string; dockerCheck?: () => Promise<boolean> } = {}
): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const adapter = options.adapter ?? defaultExecutionAdapter;
  const dockerOk = await (options.dockerCheck ?? dockerAvailableLazy)();
  const node = { version: process.version, requirement: minimumNodeRequirement, supported: nodeVersionSupported(process.version) };
  const configPath = join(options.cwd ?? process.cwd(), "capsule.config.json");
  let configStatus: DoctorReport["config"]["status"] = options.config ? "invalid" : "ok";
  if (!options.config) {
    configStatus = await access(configPath).then(
      () => "ok" as const,
      () => "absent" as const
    );
  }
  const known = executionAdapterNames().includes(adapter);
  const providers = providerCredentialDiagnostics(env, options.provider ?? options.adapter);
  const adapterCredentials = known ? providerCredentialDiagnostics(env, adapter) : [];
  const blockers: string[] = [];
  if (!node.supported) blockers.push(`Node ${node.version} is older than ${minimumNodeRequirement}`);
  if (options.config) blockers.push(`capsule.config.json is invalid: ${options.config}`);
  if (!known) blockers.push(`unknown adapter "${adapter}"`);
  if (adapter === "docker" && !dockerOk) blockers.push("Docker is not reachable; start Docker or pick another adapter with --adapter");
  for (const diagnostic of adapterCredentials) {
    const required = credentialRequirements.find((entry) => entry.provider === diagnostic.provider)?.requiredAll ?? [];
    const missing = diagnostic.missingEnv.filter((name) => required.includes(name));
    if (missing.length > 0) blockers.push(`set ${missing.join(", ")}`);
  }
  const checks: DoctorCheck[] = [
    { check: "Node", status: node.supported ? "ok" : "unsupported", details: `${node.version} (${node.requirement})` },
    { check: "Docker", status: dockerOk ? "ok" : "missing", details: dockerOk ? "reachable" : "not reachable" },
    { check: "Config", status: configStatus, details: options.config ?? configPath },
    { check: "Adapter", status: blockers.length === 0 ? "ok" : "missing", details: adapter }
  ];
  return {
    adapter,
    ready: blockers.length === 0,
    blockers,
    node,
    docker: dockerOk ? "available" : "unavailable",
    config: { path: configPath, status: configStatus, ...(options.config ? { message: options.config } : {}) },
    checks,
    providers
  };
}

export function capabilityExplanations(capabilities: CapabilityMap): SupportLevelExplanation[] {
  return uniqueCapabilityPaths(capabilities).map((path) => explainSupportLevel(capabilities, path));
}

function createCapabilityReport(adapter: string, capabilities: CapabilityMap): CapabilityReport {
  return {
    adapter,
    capabilities,
    entries: capabilityExplanations(capabilities)
  };
}

function formatTable(columns: string[], rows: string[][]): string {
  const widths = columns.map((column, index) => Math.max(column.length, ...rows.map((row) => row[index]?.length ?? 0)));
  const formatRow = (values: string[]): string =>
    values
      .map((value, index) => value.padEnd(widths[index] ?? value.length))
      .join("  ")
      .trimEnd();
  return [formatRow(columns), formatRow(widths.map((width) => "-".repeat(width))), ...rows.map(formatRow)].join("\n");
}

// Pretty JSON for a terminal, one compact line for pipes and files. The shape is the same.
function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, process.stdout.isTTY ? 2 : undefined));
}

function printReport(parsed: ParsedArgs, report: unknown, table: string): void {
  if (parsed.json) printJson(report);
  else console.log(table);
}

function formatCapabilityTable(report: CapabilityReport, options: { explain?: boolean } = {}): string {
  const columns = options.explain ? ["Capability", "Level", "Supported", "Guidance"] : ["Capability", "Level", "Supported", "Summary"];
  const rows = report.entries.map((entry) => [entry.path, entry.level, entry.supported ? "yes" : "no", options.explain ? entry.guidance : entry.summary]);

  return [`Adapter: ${report.adapter}`, "", formatTable(columns, rows)].join("\n");
}

function formatDoctorReport(report: DoctorReport): string {
  const providerRows = report.providers.map((provider) => [
    provider.provider,
    provider.status,
    provider.configuredEnv.join(", ") || "-",
    provider.missingEnv.join(", ") || "-"
  ]);
  return [
    `Capsule doctor: ${report.ready ? "ready" : "not ready"} for ${report.adapter}`,
    "",
    formatTable(
      ["Check", "Status", "Details"],
      report.checks.map((check) => [check.check, check.status, printable(check.details)])
    ),
    "",
    "Providers",
    formatTable(["Provider", "Status", "Configured", "Missing"], providerRows.length > 0 ? providerRows : [["-", "-", "-", "-"]])
  ].join("\n");
}

function formatProviderSelectionReport(report: ProviderSelectionReport): string {
  const rows = report.results.map((result) => [
    result.provider,
    String(result.score),
    `${result.requiredSatisfied}/${result.requiredTotal}`,
    `${result.optionalSatisfied}/${result.optionalTotal}`,
    result.missingRequired
      .map((entry) => entry.path)
      .slice(0, 3)
      .join(", ") || "-"
  ]);
  return [
    `Provider selection: ${report.recipe.id}`,
    report.recipe.title,
    "",
    formatTable(["Provider", "Score", "Required", "Optional", "Missing required"], rows)
  ].join("\n");
}

function formatProviderComparisonReport(report: ProviderCapabilityComparison): string {
  const providers = [report.left, report.right].map((entry) => [
    entry.provider,
    String(entry.compatibility.score),
    `${entry.compatibility.requiredSatisfied}/${entry.compatibility.requiredTotal}`,
    `${entry.compatibility.optionalSatisfied}/${entry.compatibility.optionalTotal}`
  ]);
  const diffRows = report.diff.map((entry) => [entry.path, entry.left, entry.right]);
  return [
    `Provider comparison: ${report.left.provider} vs ${report.right.provider}`,
    "",
    formatTable(["Provider", "Score", "Required", "Optional"], providers),
    "",
    "Capability differences",
    formatTable(["Capability", report.left.provider, report.right.provider], diffRows.length > 0 ? diffRows : [["-", "-", "-"]])
  ].join("\n");
}

function assertPolicyExplainCapability(path: string | undefined): CapabilityPath {
  if (!path) {
    throw usageError("Missing --capability for policy explain.", "missing_value");
  }
  if (!path.includes(".")) {
    throw usageError(`Invalid capability path "${path}". Use dot notation such as job.run.`);
  }
  return path as CapabilityPath;
}

// The spec file is parsed JSON, so PolicyInput.now arrives as a string. Coerce it to a Date and
// reject invalid values with a clear message instead of letting a string reach input.now.toISOString().
export function coercePolicySpecNow(value: unknown): Date | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === "string" || typeof value === "number") {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw invalidConfig(`Invalid "now" in policy spec: ${JSON.stringify(value)}. Use an ISO 8601 date string such as 2026-01-01T00:00:00.000Z.`);
    }
    return date;
  }
  throw invalidConfig(`Invalid "now" in policy spec: expected an ISO 8601 date string, received ${typeof value}.`);
}

function redactResourceScope(resource: CapsuleApprovalResourceScope, policy: CapsulePolicy): CapsuleApprovalResourceScope {
  return {
    ...resource,
    ...(resource.id === undefined ? {} : { id: redactSensitiveText(resource.id, undefined, policy) }),
    ...(resource.name === undefined ? {} : { name: redactSensitiveText(resource.name, undefined, policy) }),
    ...(resource.path === undefined ? {} : { path: redactSensitiveText(resource.path, undefined, policy) })
  };
}

// Env keys are safe by construction, but approval.reason and resource name/id/path echo user
// values verbatim. Run them through the same redaction the rest of Capsule applies before printing.
export function redactPolicyExplanation(explanation: ReturnType<typeof explainPolicy>): ReturnType<typeof explainPolicy> {
  const { input } = explanation;
  const policy = explanation.applied;
  return {
    ...explanation,
    input: {
      ...input,
      ...(input.approval === undefined
        ? {}
        : {
            approval: {
              ...input.approval,
              ...(input.approval.reason === undefined ? {} : { reason: redactSensitiveText(input.approval.reason, undefined, policy) }),
              ...(input.approval.resources === undefined
                ? {}
                : { resources: input.approval.resources.map((resource) => redactResourceScope(resource, policy)) })
            }
          }),
      ...(input.resource === undefined ? {} : { resource: redactResourceScope(input.resource, policy) })
    }
  };
}

type PolicyFieldKind = "boolean" | "string" | "stringArray" | "number";

// Every field each policy section accepts, with its JSON type. A field outside this map, or of the wrong
// type, is rejected: evaluatePolicy reads fields by exact name, so a misspelled field (for example
// approvals.requried) would otherwise be dropped and the restriction the user wrote down would not apply.
const policySectionFields: Record<string, Record<string, PolicyFieldKind>> = {
  network: { mode: "string", allowedHosts: "stringArray" },
  filesystem: { read: "stringArray", write: "stringArray" },
  secrets: { allowed: "stringArray", redactFromLogs: "boolean", redactionProfile: "string", redactKeys: "stringArray" },
  limits: { timeoutMs: "number", maxStdoutBytes: "number", maxStderrBytes: "number", memoryMb: "number", cpu: "number" },
  cost: { maxUsd: "number" },
  ttl: { maxMs: "number" },
  approvals: { required: "boolean", reason: "string" }
};
const policySectionKeys = new Set(Object.keys(policySectionFields));
const policyNetworkModes = new Set(["none", "allowlist", "all"]);
const policyRedactionProfiles = new Set(["standard", "strict"]);

function policyFieldMatches(kind: PolicyFieldKind, value: unknown): boolean {
  switch (kind) {
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "stringArray":
      return Array.isArray(value) && value.every((item) => typeof item === "string");
    case "number":
      return typeof value === "number" && Number.isFinite(value) && value >= 0;
  }
}

const policyFieldKindLabels: Record<PolicyFieldKind, string> = {
  boolean: "a boolean",
  string: "a string",
  stringArray: "an array of strings",
  number: "a finite non-negative number"
};

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

// Structural check only: a misspelled section (for example "netwrok") or field (for example
// approvals.requried) would otherwise be ignored by policy evaluation and silently run without the
// restriction the user wrote down.
function assertCapsulePolicyShape(value: unknown, label: string): CapsulePolicy {
  const record = assertJsonObject(value, label);
  for (const [key, section] of Object.entries(record)) {
    if (key === "$schema") {
      continue;
    }
    const fields = Object.hasOwn(policySectionFields, key) ? policySectionFields[key] : undefined;
    if (fields === undefined) {
      throw invalidConfig(`${label} has unknown policy section ${JSON.stringify(key)}. Known sections: ${[...policySectionKeys].join(", ")}.`);
    }
    const sectionRecord = assertJsonObject(section, `${label} section ${key}`);
    for (const [field, fieldValue] of Object.entries(sectionRecord)) {
      const kind = Object.hasOwn(fields, field) ? fields[field] : undefined;
      if (kind === undefined) {
        throw invalidConfig(`${label} has unknown field ${JSON.stringify(field)} in policy section ${key}. Known fields: ${Object.keys(fields).join(", ")}.`);
      }
      if (!policyFieldMatches(kind, fieldValue)) {
        throw invalidConfig(`${label} ${key}.${field} must be ${policyFieldKindLabels[kind]}.`);
      }
    }
  }
  const network = record.network as { mode?: unknown } | undefined;
  if (network !== undefined && !policyNetworkModes.has(String(network.mode))) {
    throw invalidConfig(`${label} network.mode must be one of ${[...policyNetworkModes].join(", ")}.`);
  }
  const secrets = record.secrets as { redactionProfile?: unknown } | undefined;
  if (secrets?.redactionProfile !== undefined && !policyRedactionProfiles.has(String(secrets.redactionProfile))) {
    throw invalidConfig(`${label} secrets.redactionProfile must be one of ${[...policyRedactionProfiles].join(", ")}.`);
  }
  return record as CapsulePolicy;
}

// The single place the CLI turns --policy-file or capsule.config.json policyFile into the effective
// policy. Every command that can reach a provider, and policy explain, use this result, so what
// explain reports is what run enforces. A selected file that is missing or invalid fails here, before
// any adapter is created. No selection means no policy, as for a direct SDK caller.
async function loadEffectivePolicy(parsed: ParsedArgs): Promise<CapsulePolicy | undefined> {
  if (parsed.policyFile === undefined) {
    return undefined;
  }
  const label = `Policy file ${JSON.stringify(parsed.policyFile)} (from ${parsed.policyFileSource === "config" ? "capsule.config.json policyFile" : "--policy-file"})`;
  if (parsed.policyFile.length === 0) {
    throw invalidConfig(`${label} is empty. No provider was contacted.`);
  }
  let text: string;
  try {
    text = await readFile(parsed.policyFile, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "read failed";
    throw new Error(`${label} could not be read (${code}). No provider was contacted.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalidConfig(`${label} is not valid JSON. No provider was contacted.`);
  }
  return deepFreeze(assertCapsulePolicyShape(value, label));
}

async function createPolicyExplainReport(parsed: ParsedArgs): Promise<PolicyExplainReport> {
  const policy = (await loadEffectivePolicy(parsed)) ?? {};
  const capsule = await createCapsule(parsed, policy);
  const capabilityPath = assertPolicyExplainCapability(parsed.capability);
  const support = capsule.supportLevel(capabilityPath);
  const spec = await readJsonObjectFile<Omit<PolicyInput, "capabilityPath" | "supportLevel">>(parsed.specFile, {});
  const now = coercePolicySpecNow((spec as { now?: unknown }).now);

  return {
    adapter: capsule.adapterName(),
    capabilityPath,
    supportLevel: support,
    policy: redactPolicyExplanation(
      explainPolicy(policy, {
        ...spec,
        now,
        capabilityPath,
        supportLevel: support
      })
    )
  };
}

// ed25519-only: the "public key" verification path Capsule ships. RSA/EC would need a hash
// algorithm passed to crypto.verify; add a branch here if a signer ever emits them.
// ponytail: ed25519 only, extend when a non-ed25519 signer appears.
function createPublicKeyVerifier(publicKeyPem: string): ReceiptVerifier {
  const key = createPublicKey(publicKeyPem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw usageError(`Unsupported --public-key type "${key.asymmetricKeyType ?? "unknown"}". receipt verify --public-key supports ed25519 keys.`);
  }
  return {
    algorithm: "ed25519",
    verify: (payload, signature) => {
      try {
        return verifySignature(null, Buffer.from(payload, "utf8"), key, Buffer.from(signature, "base64"));
      } catch {
        return false;
      }
    }
  };
}

async function resolvePublicKeyPem(input: string): Promise<string> {
  return input.includes("-----BEGIN") ? input : readFile(input, "utf8");
}

async function createReceiptVerifyReport(parsed: ParsedArgs): Promise<ReceiptVerifyReport> {
  if (!parsed.receiptFile) {
    throw usageError("Missing --receipt-file for receipt verify.", "missing_value");
  }
  const verifier = parsed.publicKey ? createPublicKeyVerifier(await resolvePublicKeyPem(parsed.publicKey)) : undefined;
  try {
    // Receipts are verified as they are read; only the per-receipt reports are kept (PERF-11). A read
    // error part-way still discards every report, exactly as reading the whole file first did.
    const verified = [];
    for await (const receipt of jsonlReceiptStore(parsed.receiptFile).iterate()) {
      const report = verifyReceipt(receipt, { verifier, requireSignature: parsed.requireSignature });
      // Without a verifier, a signature can only be confirmed present, not authentic. Under
      // --require-signature that must fail unless the caller downgrades to a presence check.
      const rejectUnverified =
        parsed.requireSignature === true && parsed.allowUnverifiedSignatures !== true && report.signature.status === "present-unverified";
      verified.push({
        id: receipt.id,
        type: receipt.type,
        capabilityPath: receipt.capabilityPath,
        ...report,
        valid: report.valid && !rejectUnverified,
        ...(rejectUnverified
          ? { notes: ["Signature is present but unverified; supply --public-key or pass --allow-unverified-signatures to accept presence only."] }
          : {})
      });
    }
    const failed = verified.filter((entry) => !entry.valid).length;
    const notes: string[] = [];
    const emptyStore = verified.length === 0;
    if (emptyStore) {
      notes.push("receipts: 0 (store is readable but contains no receipts; nothing to verify).");
    }
    // An empty store cannot satisfy --require-signature: there is no signed receipt to confirm.
    const emptyStoreUnderRequireSignature = emptyStore && parsed.requireSignature === true;
    return {
      store: {
        path: parsed.receiptFile,
        readable: true,
        receiptCount: verified.length
      },
      summary: {
        valid: failed === 0 && !emptyStoreUnderRequireSignature,
        checked: verified.length,
        failed
      },
      notes,
      receipts: verified
    };
  } catch (error) {
    return {
      store: {
        path: parsed.receiptFile,
        readable: false,
        receiptCount: 0,
        error: error instanceof Error ? error.message : String(error)
      },
      summary: {
        valid: false,
        checked: 0,
        failed: 0
      },
      notes: [],
      receipts: []
    };
  }
}

interface ReceiptInspectReport {
  store: { path: string; receiptCount: number };
  receipts: CapsuleReceipt[];
}

// Pretty-prints stored receipts as-is. No signature or schema validation: use receipt verify for that.
async function createReceiptInspectReport(parsed: ParsedArgs): Promise<ReceiptInspectReport> {
  if (!parsed.receiptFile) {
    throw usageError("Missing --receipt-file for receipt inspect.", "missing_value");
  }
  // Streamed so that --id keeps only the matching receipts in memory.
  let receiptCount = 0;
  const selected: CapsuleReceipt[] = [];
  for await (const receipt of jsonlReceiptStore(parsed.receiptFile).iterate()) {
    receiptCount += 1;
    if (!parsed.id || receipt.id === parsed.id) selected.push(receipt);
  }
  if (parsed.id && selected.length === 0) {
    throw new Error(`No receipt with id "${parsed.id}" in ${parsed.receiptFile}.`);
  }
  return {
    store: { path: parsed.receiptFile, receiptCount },
    receipts: selected
  };
}

// JSONL for a log or SIEM pipeline: each receipt as stored, then its policy decision, for receipts that
// started in [since, until). Streamed, so a large store is never held in memory.
async function exportAudit(parsed: ParsedArgs): Promise<void> {
  if (!parsed.receiptFile) throw usageError("Missing --receipt-file for audit export.", "missing_value");
  const bound = (flag: string, value: string | undefined) => {
    if (value === undefined) return undefined;
    // A date alone is midnight UTC, as ISO 8601 and Date.parse read it.
    const time = /^\d{4}-\d\d-\d\d(T|$)/.test(value) ? Date.parse(value) : Number.NaN;
    if (Number.isNaN(time)) throw usageError(`--${flag} must be an ISO 8601 date or time, for example 2026-11-01 or 2026-11-01T00:00:00Z.`);
    return time;
  };
  const since = bound("since", parsed.since);
  const until = bound("until", parsed.until);
  const bounded = since !== undefined || until !== undefined;
  // A receipt whose startedAt is not a time cannot be placed in a window: exported when there is no
  // window, otherwise left out and named on stderr, never dropped silently.
  const unplaced: string[] = [];
  for await (const receipt of jsonlReceiptStore(parsed.receiptFile).iterate()) {
    if (bounded) {
      const time = Date.parse(receipt.startedAt);
      if (Number.isNaN(time)) {
        unplaced.push(receipt.id);
        continue;
      }
      if (time < (since ?? -Infinity) || time >= (until ?? Infinity)) continue;
    }
    const at = receipt.startedAt;
    const { decision, notes = [] } = receipt.policy;
    const decided = { kind: "decision", at, receipt_id: receipt.id, provider: receipt.provider, capability: receipt.capabilityPath, decision, notes };
    if (!process.stdout.write(`${JSON.stringify({ kind: "receipt", at, receipt })}\n${JSON.stringify(decided)}\n`)) await once(process.stdout, "drain");
  }
  if (unplaced.length > 0) {
    const noun = unplaced.length === 1 ? "receipt" : "receipts";
    process.stderr.write(`audit export: left out ${unplaced.length} ${noun} whose startedAt is not a time: ${unplaced.join(", ")}\n`);
  }
}

function formatPresetCatalogTable(entries: PresetCatalogEntry[]): string {
  return formatTable(
    ["ID", "Package", "Description"],
    entries.map((entry) => [entry.id, entry.package, entry.description])
  );
}

async function createPreviewPlanReport(parsed: ParsedArgs): Promise<PreviewDryRunReceiptBundle> {
  const config = await readPreviewConfigFile(parsed.configFile);
  return createPreviewDryRunReceiptBundle(await createPreviewPlanFromConfig(config, await loadEffectivePolicy(parsed)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertRecordValue(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw invalidConfig(`${label} must be a JSON object.`);
  }
  return value;
}

function assertStringValue(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidConfig(`${label} must be a non-empty string.`);
  }
  return value;
}

function optionalBooleanValue(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw invalidConfig(`${label} must be a boolean.`);
  }
  return value;
}

function optionalNumberValue(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw invalidConfig(`${label} must be a finite number.`);
  }
  return value;
}

function optionalObjectValue(value: unknown, label: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  return assertRecordValue(value, label);
}

function optionalStringRecord(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const record = assertRecordValue(value, label);
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== "string") {
      throw invalidConfig(`${label}.${key} must be a string.`);
    }
  }
  return record as Record<string, string>;
}

function previewConfigResources<TSpec>(value: unknown, label: string): Array<PreviewConfigResource<TSpec>> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw invalidConfig(`${label} must be an array.`);
  }
  return value.map((entry, index) => {
    const record = assertRecordValue(entry, `${label}[${index}]`);
    return {
      adapter: assertStringValue(record.adapter, `${label}[${index}].adapter`),
      options: optionalObjectValue(record.options, `${label}[${index}].options`),
      spec: assertRecordValue(record.spec, `${label}[${index}].spec`) as TSpec
    };
  });
}

function validatePreviewConfig(record: Record<string, unknown>, label: string): PreviewConfigFile {
  return {
    name: assertStringValue(record.name, `${label}.name`),
    source: optionalObjectValue(record.source, `${label}.source`) as CreatePreviewSpec["source"] | undefined,
    ttlMs: optionalNumberValue(record.ttlMs, `${label}.ttlMs`),
    requireRealProviders: optionalBooleanValue(record.requireRealProviders, `${label}.requireRealProviders`),
    allowMockProviders: optionalBooleanValue(record.allowMockProviders, `${label}.allowMockProviders`),
    labels: optionalStringRecord(record.labels, `${label}.labels`),
    databases: previewConfigResources<CreateDatabaseBranchSpec>(record.databases, `${label}.databases`),
    services: previewConfigResources<DeployServiceSpec>(record.services, `${label}.services`),
    edges: previewConfigResources<DeployEdgeSpec>(record.edges, `${label}.edges`),
    jobs: previewConfigResources<RunJobSpec>(record.jobs, `${label}.jobs`)
  };
}

async function readPreviewConfigFile(path: string | undefined): Promise<PreviewConfigFile> {
  if (!path) {
    throw usageError("Missing --config-file for preview create.", "missing_value");
  }
  return validatePreviewConfig(assertJsonObject(parseJsonText(await readFile(path, "utf8"), path), path), path);
}

function previewResourceConfigs(
  config: PreviewConfigFile
): Array<{ kind: PreviewResourceKind; config: PreviewConfigResource<CreateDatabaseBranchSpec | DeployServiceSpec | DeployEdgeSpec | RunJobSpec> }> {
  return [
    ...(config.databases ?? []).map((entry) => ({ kind: "database" as const, config: entry })),
    ...(config.services ?? []).map((entry) => ({ kind: "service" as const, config: entry })),
    ...(config.edges ?? []).map((entry) => ({ kind: "edge" as const, config: entry })),
    ...(config.jobs ?? []).map((entry) => ({ kind: "job" as const, config: entry }))
  ];
}

const previewAdapterOptionKeys = new Set<keyof ParsedArgs>([
  "image",
  "database",
  "role",
  "apiUrl",
  "target",
  "appName",
  "compatibilityDate",
  "workersDevSubdomain",
  "zoneId",
  "routes",
  "projectId",
  "location",
  "projectName",
  "namespace",
  "context",
  "kubeconfig",
  "region",
  "functionName",
  "subscriptionId",
  "resourceGroup",
  "environmentId",
  "cluster",
  "taskDefinition",
  "containerName",
  "subnets",
  "securityGroups",
  "subnetId",
  "imageId",
  "instanceType"
]);

function parsedArgsFromPreviewAdapterConfig(adapter: string, options: Record<string, unknown> | undefined): ParsedArgs {
  const parsed: ParsedArgs = { adapter: canonicalAdapterName(adapter), adapterSource: "preview", rest: [] };
  for (const [key, value] of Object.entries(options ?? {})) {
    if (!previewAdapterOptionKeys.has(key as keyof ParsedArgs)) {
      throw invalidConfig(`Unsupported preview adapter option "${key}" for ${adapter}.`);
    }
    (parsed as unknown as Record<string, unknown>)[key] = value;
  }
  return parsed;
}

async function createPreviewCapsule(config: { adapter: string; options?: Record<string, unknown> }, policy: CapsulePolicy | undefined): Promise<Capsule> {
  const mockFactory = mockAdapterFactories[config.adapter];
  if (mockFactory) {
    return new Capsule({ adapter: mockFactory(), policy, receipts: true });
  }
  return await createCapsule(parsedArgsFromPreviewAdapterConfig(config.adapter, config.options), policy);
}

// Capsules are created sequentially in config order so adapter errors surface deterministically.
async function previewBindings<TSpec>(
  entries: Array<PreviewConfigResource<TSpec>> | undefined,
  policy: CapsulePolicy | undefined
): Promise<Array<{ capsule: Capsule; spec: TSpec }> | undefined> {
  if (!entries) {
    return undefined;
  }
  const bindings: Array<{ capsule: Capsule; spec: TSpec }> = [];
  for (const entry of entries) {
    bindings.push({ capsule: await createPreviewCapsule(entry, policy), spec: entry.spec });
  }
  return bindings;
}

async function createPreviewPlanFromConfig(config: PreviewConfigFile, policy: CapsulePolicy | undefined): Promise<PreviewPlan> {
  return {
    name: config.name,
    source: config.source,
    ttlMs: config.ttlMs,
    requireRealProviders: config.requireRealProviders,
    allowMockProviders: config.allowMockProviders,
    labels: config.labels,
    databases: await previewBindings(config.databases, policy),
    services: await previewBindings(config.services, policy),
    edges: await previewBindings(config.edges, policy),
    jobs: await previewBindings(config.jobs, policy)
  };
}

function serializePreviewResourceRecord(resource: PreviewResourceRecord, cleanup?: SerializedPreviewCleanupAction): SerializedPreviewResourceRecord {
  return {
    ref: resource.ref,
    type: resource.type,
    kind: resource.kind,
    id: resource.id,
    provider: resource.provider,
    name: resource.name,
    url: resource.url,
    status: resource.status,
    receipt: resource.receipt,
    cleanupActionId: cleanup?.actionId,
    cleanupOrder: cleanup?.cleanupOrder,
    cleanup,
    cleanupDisposition: resource.cleanupDisposition,
    ...(resource.residual === undefined ? {} : { residual: resource.residual })
  };
}

function serializeCleanupAction(
  resource: PreviewResourceRecord,
  config: PreviewConfigResource<unknown> | undefined,
  action: PreviewCleanupPlan["actions"][number] | undefined
): SerializedPreviewCleanupAction | undefined {
  if (!resource.cleanup || !config) {
    return undefined;
  }
  return {
    actionId: action?.actionId,
    cleanupOrder: action?.cleanupOrder,
    kind: resource.cleanup.kind,
    adapter: config.adapter,
    options: config.options,
    capabilityPath: resource.cleanup.capabilityPath,
    spec: action?.spec ?? resource.cleanup.spec,
    idempotencyKey: action?.idempotencyKey,
    reversible: action?.reversible
  };
}

function createPreviewCleanupPlanFile(
  preview: PreviewEnvironment,
  resources: PreviewResourceRecord[],
  config: PreviewConfigFile,
  cleanupPlan: PreviewCleanupPlan
): PreviewCleanupPlanFile {
  const configs = previewResourceConfigs(config);
  // Join by graph-local ref, never by native id: equal native ids across providers or projects of one
  // provider must not attach one resource's cleanup action and spec to another (COMP-01, GAP-06).
  const actionByRef = new Map(cleanupPlan.actions.map((action) => [action.resourceRef, action]));
  return {
    schema: previewCleanupPlanFileSchema,
    id: cleanupPlan.id,
    previewId: cleanupPlan.previewId,
    createdAt: cleanupPlan.createdAt,
    cleanupOrder: cleanupPlan.cleanupOrder,
    cleanupActionCount: cleanupPlan.cleanupActionCount,
    unsupportedCleanupCount: cleanupPlan.unsupportedCleanupCount,
    actions: cleanupPlan.actions,
    preview,
    // A residual record comes from the failed step at residual.order; every other record's index is its
    // plan order, because records are appended in plan order.
    resources: resources.map((resource, index) =>
      serializePreviewResourceRecord(
        resource,
        serializeCleanupAction(
          resource,
          configs[resource.residual?.order ?? index]?.config,
          resource.ref === undefined ? undefined : actionByRef.get(resource.ref)
        )
      )
    )
  };
}

async function writePreviewCleanupPlanFile(path: string, cleanupPlan: PreviewCleanupPlanFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(cleanupPlan, null, 2)}\n`, "utf8");
}

// A failure part-way still leaves real provider resources. Their cleanup bindings (and any residual
// locators from the failed step) are written to --cleanup-file so `preview destroy` can remove them, or
// printed to stderr when no file was given, before the original error is rethrown.
async function recordFailedPreviewCreate(error: unknown, parsed: ParsedArgs, config: PreviewConfigFile): Promise<void> {
  if (!(error instanceof PreviewCreationError) || error.resources.length === 0 || !error.cleanupPlan) {
    return;
  }
  const cleanupPlan = createPreviewCleanupPlanFile(error.preview, error.resources, config, error.cleanupPlan);
  const count = error.resources.length;
  if (parsed.cleanupFile) {
    await writePreviewCleanupPlanFile(parsed.cleanupFile, cleanupPlan);
    console.error(
      `Preview creation failed after ${count} resource(s) were created or left behind. Recovery bindings were written to ${parsed.cleanupFile}; run capsule preview destroy --cleanup-file ${parsed.cleanupFile} to remove them.`
    );
    return;
  }
  console.error(
    `Preview creation failed after ${count} resource(s) were created or left behind, and no --cleanup-file was given. Save the recovery bindings below to a file and run capsule preview destroy --cleanup-file <file>:`
  );
  console.error(JSON.stringify(cleanupPlan, null, 2));
}

async function createPreviewCreateReport(parsed: ParsedArgs): Promise<PreviewCreateReport> {
  const policy = await loadEffectivePolicy(parsed);
  const config = await readPreviewConfigFile(parsed.configFile);
  let result: Awaited<ReturnType<typeof createPreviewGraph>>;
  try {
    result = await createPreviewGraph(await createPreviewPlanFromConfig(config, policy));
  } catch (error) {
    await recordFailedPreviewCreate(error, parsed, config);
    throw error;
  }
  const cleanupPlan = createPreviewCleanupPlanFile(result.preview, result.resources, config, result.cleanupPlan);
  if (parsed.cleanupFile) {
    await writePreviewCleanupPlanFile(parsed.cleanupFile, cleanupPlan);
  }
  const cleanupActionCount = cleanupPlan.resources.filter((resource) => resource.cleanup).length;
  return {
    preview: result.preview,
    resources: cleanupPlan.resources,
    receipts: result.receipts,
    cleanupPlan: {
      schema: cleanupPlan.schema,
      id: cleanupPlan.id,
      previewId: cleanupPlan.previewId,
      cleanupOrder: cleanupPlan.cleanupOrder,
      path: parsed.cleanupFile,
      resourceCount: cleanupPlan.resources.length,
      cleanupActionCount,
      unsupportedCleanupCount: cleanupPlan.resources.length - cleanupActionCount
    }
  };
}

const previewResourceKinds: readonly PreviewResourceKind[] = ["database", "service", "edge", "job"];

function assertPreviewResourceKind(value: unknown, label: string): PreviewResourceKind {
  if (typeof value !== "string" || !previewResourceKinds.includes(value as PreviewResourceKind)) {
    throw invalidConfig(`${label} must be one of ${previewResourceKinds.join(", ")}.`);
  }
  return value as PreviewResourceKind;
}

function optionalStringValue(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return assertStringValue(value, label);
}

// Each action is validated field by field instead of cast, so a malformed or hand-edited file fails
// before any Capsule is created. Identity binding against the resources happens in @capsule-sdk/preview.
function validatePreviewCleanupActions(value: unknown, label: string): PreviewCleanupPlan["actions"] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw invalidConfig(`${label} must be an array.`);
  }
  return value.map((item, index) => {
    const at = `${label}[${index}]`;
    const action = assertRecordValue(item, at);
    if (action.reversible !== true) {
      throw invalidConfig(`${at}.reversible must be true.`);
    }
    const resourceScope = optionalStringRecord(action.resourceScope, `${at}.resourceScope`);
    const resourceRef = optionalStringValue(action.resourceRef, `${at}.resourceRef`);
    const resourceAdapter = optionalStringValue(action.resourceAdapter, `${at}.resourceAdapter`);
    const resourceName = optionalStringValue(action.resourceName, `${at}.resourceName`);
    const cleanupOrder = optionalNumberValue(action.cleanupOrder, `${at}.cleanupOrder`);
    if (cleanupOrder === undefined) {
      throw invalidConfig(`${at}.cleanupOrder must be a number.`);
    }
    return {
      actionId: assertStringValue(action.actionId, `${at}.actionId`),
      cleanupOrder,
      kind: assertPreviewResourceKind(action.kind, `${at}.kind`),
      ...(resourceRef === undefined ? {} : { resourceRef }),
      resourceId: assertStringValue(action.resourceId, `${at}.resourceId`),
      resourceProvider: assertStringValue(action.resourceProvider, `${at}.resourceProvider`),
      ...(resourceAdapter === undefined ? {} : { resourceAdapter }),
      ...(resourceScope === undefined ? {} : { resourceScope }),
      ...(resourceName === undefined ? {} : { resourceName }),
      capabilityPath: assertStringValue(action.capabilityPath, `${at}.capabilityPath`) as CapabilityPath,
      spec: { ...assertRecordValue(action.spec, `${at}.spec`) },
      idempotencyKey: assertStringValue(action.idempotencyKey, `${at}.idempotencyKey`),
      reversible: true
    };
  });
}

function validateSerializedCleanup(value: unknown, label: string): SerializedPreviewCleanupAction | undefined {
  if (value === undefined) return undefined;
  const cleanup = assertRecordValue(value, label);
  const options = cleanup.options === undefined ? undefined : assertRecordValue(cleanup.options, `${label}.options`);
  if (cleanup.reversible !== undefined && cleanup.reversible !== true) {
    throw invalidConfig(`${label}.reversible must be true when present.`);
  }
  return {
    actionId: optionalStringValue(cleanup.actionId, `${label}.actionId`),
    cleanupOrder: optionalNumberValue(cleanup.cleanupOrder, `${label}.cleanupOrder`),
    kind: assertPreviewResourceKind(cleanup.kind, `${label}.kind`),
    adapter: assertStringValue(cleanup.adapter, `${label}.adapter`),
    options,
    capabilityPath: assertStringValue(cleanup.capabilityPath, `${label}.capabilityPath`) as CapabilityPath,
    spec: { ...assertRecordValue(cleanup.spec, `${label}.spec`) },
    idempotencyKey: optionalStringValue(cleanup.idempotencyKey, `${label}.idempotencyKey`),
    reversible: cleanup.reversible === true ? true : undefined
  };
}

function validatePreviewCleanupPlan(record: Record<string, unknown>, label: string): PreviewCleanupPlanFile {
  if (record.schema !== previewCleanupPlanFileSchema && record.schema !== legacyPreviewCleanupPlanFileSchema) {
    throw invalidConfig(`${label}.schema must be ${previewCleanupPlanFileSchema}.`);
  }
  const preview = assertRecordValue(record.preview, `${label}.preview`) as unknown as PreviewEnvironment;
  const resources = record.resources;
  if (!Array.isArray(resources)) {
    throw invalidConfig(`${label}.resources must be an array.`);
  }
  const previewId = typeof record.previewId === "string" ? record.previewId : preview.id;
  return {
    schema: previewCleanupPlanFileSchema,
    id: typeof record.id === "string" ? record.id : `cleanup_${previewId}`,
    previewId,
    createdAt: assertStringValue(record.createdAt, `${label}.createdAt`),
    cleanupOrder: typeof record.cleanupOrder === "string" ? (record.cleanupOrder as "reverse-create-order") : "reverse-create-order",
    cleanupActionCount: typeof record.cleanupActionCount === "number" ? record.cleanupActionCount : 0,
    unsupportedCleanupCount: typeof record.unsupportedCleanupCount === "number" ? record.unsupportedCleanupCount : 0,
    actions: validatePreviewCleanupActions(record.actions, `${label}.actions`),
    preview,
    resources: resources.map((resource, index) => {
      const entry = assertRecordValue(resource, `${label}.resources[${index}]`);
      const cleanup = validateSerializedCleanup(entry.cleanup, `${label}.resources[${index}].cleanup`);
      return {
        ref: optionalStringValue(entry.ref, `${label}.resources[${index}].ref`),
        type: assertStringValue(entry.type, `${label}.resources[${index}].type`),
        kind: assertPreviewResourceKind(entry.kind, `${label}.resources[${index}].kind`),
        id: assertStringValue(entry.id, `${label}.resources[${index}].id`),
        provider: assertStringValue(entry.provider, `${label}.resources[${index}].provider`),
        name: typeof entry.name === "string" ? entry.name : undefined,
        url: typeof entry.url === "string" ? entry.url : undefined,
        status: typeof entry.status === "string" ? entry.status : undefined,
        receipt: entry.receipt as CapsuleReceipt | undefined,
        cleanupActionId: typeof entry.cleanupActionId === "string" ? entry.cleanupActionId : undefined,
        cleanupOrder: typeof entry.cleanupOrder === "number" ? entry.cleanupOrder : undefined,
        cleanup,
        cleanupDisposition: entry.cleanupDisposition as PreviewCleanupDisposition | undefined,
        ...(entry.residual === undefined ? {} : { residual: validatePreviewResidual(entry.residual, `${label}.resources[${index}].residual`) })
      };
    })
  };
}

const previewResidualOutcomes = new Set(["not-started", "pending", "completed", "failed", "unknown"]);

function validatePreviewResidual(value: unknown, label: string): PreviewResidualEffect {
  const residual = assertRecordValue(value, label);
  const locator = assertRecordValue(residual.locator, `${label}.locator`);
  const order = optionalNumberValue(residual.order, `${label}.order`);
  if (order === undefined) {
    throw invalidConfig(`${label}.order must be a number.`);
  }
  const outcome = assertStringValue(residual.outcome, `${label}.outcome`);
  if (!previewResidualOutcomes.has(outcome)) {
    throw invalidConfig(`${label}.outcome must be one of ${[...previewResidualOutcomes].join(", ")}.`);
  }
  const scope = optionalStringRecord(locator.scope, `${label}.locator.scope`);
  const nativeOperationId = optionalStringValue(locator.nativeOperationId, `${label}.locator.nativeOperationId`);
  return {
    order,
    operation: assertStringValue(residual.operation, `${label}.operation`) as CapabilityPath,
    outcome: outcome as PreviewResidualEffect["outcome"],
    locator: {
      provider: assertStringValue(locator.provider, `${label}.locator.provider`),
      kind: assertStringValue(locator.kind, `${label}.locator.kind`),
      nativeId: assertStringValue(locator.nativeId, `${label}.locator.nativeId`),
      ...(scope === undefined ? {} : { scope }),
      ...(nativeOperationId === undefined ? {} : { nativeOperationId })
    }
  };
}

async function readPreviewCleanupPlanFile(path: string | undefined): Promise<PreviewCleanupPlanFile> {
  if (!path) {
    throw usageError("Missing --cleanup-file for preview destroy.", "missing_value");
  }
  return validatePreviewCleanupPlan(assertJsonObject(parseJsonText(await readFile(path, "utf8"), path), path), path);
}

// Legacy files have no refs; fall back to kind and native id only for them.
function previewResourceKey(resource: { ref?: string; kind: PreviewResourceKind; id: string }): string {
  return resource.ref === undefined ? `id:${resource.kind}:${resource.id}` : `ref:${resource.ref}`;
}

function hydratedCleanupSpec(cleanup: { kind: PreviewResourceKind; spec: Record<string, unknown> }, parsed: ParsedArgs): Record<string, unknown> {
  const spec = { ...cleanup.spec };
  if (cleanup.kind === "database" && parsed.hardDelete) {
    spec.hardDelete = true;
  }
  if (cleanup.kind === "service") {
    if (parsed.force) spec.force = true;
    if (parsed.reason) spec.reason = parsed.reason;
  }
  return spec;
}

async function hydratePreviewCleanupResource(
  resource: SerializedPreviewResourceRecord,
  parsed: ParsedArgs,
  policy: CapsulePolicy | undefined
): Promise<PreviewResourceRecord> {
  return {
    ...(resource.ref === undefined ? {} : { ref: resource.ref }),
    type: resource.type as CapsuleDomain,
    kind: resource.kind,
    id: resource.id,
    provider: resource.provider,
    name: resource.name,
    url: resource.url,
    status: resource.status,
    receipt: resource.receipt,
    cleanup: resource.cleanup
      ? {
          kind: resource.cleanup.kind,
          capsule: await createPreviewCapsule(resource.cleanup, policy),
          capabilityPath: resource.cleanup.capabilityPath,
          spec: hydratedCleanupSpec(resource.cleanup, parsed)
        }
      : undefined,
    cleanupDisposition: resource.cleanupDisposition,
    ...(resource.residual === undefined ? {} : { residual: resource.residual })
  };
}

async function createPreviewDestroyReport(parsed: ParsedArgs, beforeCleanup: (count: number) => Promise<void>): Promise<PreviewDestroyReport> {
  const policy = await loadEffectivePolicy(parsed);
  const plan = await readPreviewCleanupPlanFile(parsed.cleanupFile);
  const sourceByKey = new Map(plan.resources.map((resource) => [previewResourceKey(resource), resource]));
  const hydrated: PreviewResourceRecord[] = [];
  for (const resource of plan.resources) {
    hydrated.push(await hydratePreviewCleanupResource(resource, parsed, policy));
  }
  // The recorded plan is passed through so @capsule-sdk/preview binds every action to its own resource
  // (by ref, or by exact unambiguous identity for legacy files) and rejects a foreign or tampered plan
  // before the first delete. Command flags such as --hard-delete apply to the bound action spec too.
  const cleanupPlan: PreviewCleanupPlan = {
    schema: previewCleanupPlanSchema,
    id: plan.id,
    previewId: plan.previewId,
    createdAt: plan.createdAt,
    cleanupOrder: plan.cleanupOrder,
    cleanupActionCount: plan.cleanupActionCount,
    unsupportedCleanupCount: plan.unsupportedCleanupCount,
    resources: [],
    actions: plan.actions.map((action) => ({ ...action, spec: hydratedCleanupSpec(action, parsed) }))
  };
  await beforeCleanup(hydrated.length);
  const cleanup = await cleanupPreviewEnvironment(plan.preview, hydrated, { cleanupPlan });
  const dispositions = cleanup.dispositions.map((entry) => {
    const source = sourceByKey.get(previewResourceKey(entry.resource));
    return {
      resource: serializePreviewResourceRecord(entry.resource, source?.cleanup),
      disposition: entry.disposition,
      receipt: entry.receipt,
      error: entry.error,
      notes: entry.notes
    };
  });
  return {
    previewId: cleanup.previewId,
    status: cleanup.status,
    summary: {
      cleaned: dispositions.filter((entry) => entry.disposition === "cleaned").length,
      partial: dispositions.filter((entry) => entry.disposition === "partial").length,
      failed: cleanup.failed.length,
      unsupported: dispositions.filter((entry) => entry.disposition === "unsupported").length,
      leaked: dispositions.filter((entry) => entry.disposition === "leaked").length
    },
    dispositions,
    receipts: cleanup.receipts,
    receipt: cleanup.receipt
  };
}

// Async because provider adapters are loaded on demand (see adapters.ts).
export async function compareProviderCapabilities(leftProvider: string, rightProvider: string): Promise<ProviderCapabilityComparison> {
  leftProvider = canonicalAdapterName(leftProvider);
  rightProvider = canonicalAdapterName(rightProvider);
  assertComparableProvider(leftProvider);
  assertComparableProvider(rightProvider);
  const leftCapabilities = (await createCapsuleForCapabilityInspection(leftProvider)).capabilities();
  const rightCapabilities = (await createCapsuleForCapabilityInspection(rightProvider)).capabilities();
  const paths = uniqueCapabilityPaths(leftCapabilities, rightCapabilities);

  return {
    left: {
      provider: leftProvider,
      compatibility: providerCompatibilityScore(leftCapabilities, paths)
    },
    right: {
      provider: rightProvider,
      compatibility: providerCompatibilityScore(rightCapabilities, paths)
    },
    diff: capabilityDiff(leftCapabilities, rightCapabilities, paths)
  };
}

// Async because provider adapters are loaded on demand (see adapters.ts).
export async function selectProvidersForRecipe(recipeId: ProviderSelectionRecipeId): Promise<ProviderSelectionReport> {
  const recipe = getProviderSelectionRecipe(recipeId);
  const candidates = await Promise.all(
    comparableProviders.map(async (provider) => ({ provider, capabilities: (await createCapsuleForCapabilityInspection(provider)).capabilities() }))
  );

  return {
    recipe,
    results: rankProvidersByRecipe(candidates, recipe)
  };
}

function completionWordList(values: readonly string[]): string {
  return values.join(" ");
}

function fishLongOption(flag: string): string {
  return flag.replace(/^--/, "");
}

function isShellCompletionTarget(value: string | undefined): value is ShellCompletionTarget {
  return typeof value === "string" && (completionShells as readonly string[]).includes(value);
}

export function createShellCompletionScript(shell: ShellCompletionTarget): string {
  const commands = completionWordList(completionCommands);
  const providers = completionWordList(completionProviders);
  const adapters = completionWordList(completionAdapters);
  const comparable = completionWordList(completionComparableProviders);
  const emulateProviders = completionWordList(emulationCatalog().providers.map(({ provider }) => provider));
  const modes = completionWordList(Object.keys(emulationModes));
  const recipes = completionWordList(completionRecipes);
  const shells = completionWordList(completionShells);
  const flags = completionWordList(completionOptions);

  if (shell === "bash") {
    return `# capsule bash completion
_capsule_completions() {
  local cur prev commands providers adapters comparable recipes shells flags word
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  commands="${commands}"
  providers="${providers}"
  adapters="${adapters}"
  comparable="${comparable}"
  recipes="${recipes}"
  shells="${shells}"
  flags="${flags}"

  for word in "\${COMP_WORDS[@]:1:COMP_CWORD-1}"; do
    [[ "$word" == -* ]] && continue
    if [[ "$word" == emulate ]]; then
      case "$prev" in
        --provider) COMPREPLY=( $(compgen -W "${emulateProviders}" -- "$cur") ); return ;;
        --mode) COMPREPLY=( $(compgen -W "${modes}" -- "$cur") ); return ;;
      esac
    fi
    break
  done

  case "$prev" in
    --adapter)
      COMPREPLY=( $(compgen -W "$adapters" -- "$cur") )
      return
      ;;
    --left|--right)
      COMPREPLY=( $(compgen -W "$comparable" -- "$cur") )
      return
      ;;
    --provider)
      COMPREPLY=( $(compgen -W "$providers" -- "$cur") )
      return
      ;;
    --recipe)
      COMPREPLY=( $(compgen -W "$recipes" -- "$cur") )
      return
      ;;
    completion)
      COMPREPLY=( $(compgen -W "$shells" -- "$cur") )
      return
      ;;
  esac

  if [[ "$COMP_CWORD" -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "$commands" -- "$cur") )
    return
  fi
  COMPREPLY=( $(compgen -W "$commands $flags" -- "$cur") )
}
complete -F _capsule_completions capsule`;
  }

  if (shell === "zsh") {
    return `#compdef capsule

_capsule() {
  local -a commands providers adapters comparable recipes shells flags modes
  local word
  commands=(${commands})
  providers=(${providers})
  adapters=(${adapters})
  comparable=(${comparable})
  for word in "\${words[@]:1}"; do
    [[ "$word" == -* ]] && continue
    if [[ "$word" == emulate ]]; then
      providers=(${emulateProviders})
      modes=(${modes})
    fi
    break
  done
  recipes=(${recipes})
  shells=(${shells})
  flags=(${completionOptions.map((option) => `'${option}'`).join(" ")})

  _arguments -C \\
    '1:command:->command' \\
    '*::arg:->arg'

  case $state in
    command)
      _describe 'capsule command' commands
      ;;
    arg)
      case \${words[CURRENT-1]} in
        --adapter) _describe 'adapter' adapters ;;
        --left|--right) _describe 'provider' comparable ;;
        --provider) _describe 'provider' providers ;;
        --mode) _describe 'mode' modes ;;
        --recipe) _describe 'recipe' recipes ;;
        completion) _describe 'shell' shells ;;
        *) _describe 'option' flags ;;
      esac
      ;;
  esac
}
_capsule "$@"`;
  }

  return [
    "# capsule fish completion",
    "complete -c capsule -f",
    ...completionCommands.map((command) => `complete -c capsule -n "__fish_use_subcommand" -a "${command}"`),
    `complete -c capsule -l adapter -xa "${adapters}"`,
    `complete -c capsule -n "not __fish_seen_subcommand_from emulate" -l provider -xa "${providers}"`,
    `complete -c capsule -n "__fish_seen_subcommand_from emulate" -l provider -xa "${emulateProviders}"`,
    `complete -c capsule -n "__fish_seen_subcommand_from emulate; and __fish_seen_subcommand_from run" -l mode -xa "${modes}"`,
    `complete -c capsule -l left -xa "${comparable}"`,
    `complete -c capsule -l right -xa "${comparable}"`,
    `complete -c capsule -l recipe -xa "${recipes}"`,
    `complete -c capsule -n "__fish_seen_subcommand_from completion" -a "${shells}"`,
    ...completionOptions
      .filter((option) => !["--adapter", "--provider", "--left", "--right", "--recipe", "--mode"].includes(option))
      .map((option) => `complete -c capsule -l ${fishLongOption(option)}`)
  ].join("\n");
}

export function liveTestCommandPlan(provider?: string, plans: LiveTestPlan[] = liveTestPlans): LiveTestPlan[] {
  const withGuardedCommands = (plan: LiveTestPlan): LiveTestPlan =>
    plan.costRisk === "billable"
      ? {
          ...plan,
          safeCommands: plan.safeCommands.map(
            (command) =>
              `${plan.costAcknowledgementEnv ?? "CAPSULE_LIVE_TEST_COST_ACK"}=1 ${plan.maxResourceCountEnv ?? liveTestMaxResourcesEnv}=${plan.maxResourceCount ?? 1} ${command}`
          )
        }
      : plan;

  if (!provider) {
    return plans.map(withGuardedCommands);
  }
  const plan = plans.find((entry) => entry.provider === provider);
  if (!plan) {
    throw usageError(`Unknown live-test provider "${provider}". Providers: ${plans.map((entry) => entry.provider).join(", ")}`);
  }
  return [withGuardedCommands(plan)];
}

function livePlanQuarantineActive(plan: LiveTestPlan, env: NodeJS.ProcessEnv): boolean {
  return Boolean(plan.quarantine && env[liveTestFlakyRevalidationEnv] !== "1");
}

function livePlanQuarantineNote(quarantine: LiveTestQuarantine): string {
  return `Quarantined flaky live test: ${quarantine.reason}. Owner: ${quarantine.owner}. Last observed failure: ${quarantine.lastObservedFailure}. Revalidate with: ${quarantine.revalidationCommand}`;
}

function readGitHubEvent(env: NodeJS.ProcessEnv): Record<string, any> | undefined {
  const eventPath = env.GITHUB_EVENT_PATH;
  if (!eventPath) return undefined;
  try {
    return JSON.parse(readFileSync(eventPath, "utf8")) as Record<string, any>;
  } catch {
    return undefined;
  }
}

function githubEventLabels(env: NodeJS.ProcessEnv, event: Record<string, any> | undefined): string[] {
  const eventLabels = [...(event?.pull_request?.labels ?? []), event?.label].flatMap((label) => (typeof label?.name === "string" ? [label.name] : []));
  const envLabels = (env.CAPSULE_LIVE_TEST_GITHUB_LABELS ?? "")
    .split(",")
    .map((label) => label.trim())
    .filter(Boolean);
  return [...eventLabels, ...envLabels];
}

function githubEventIsUntrustedFork(env: NodeJS.ProcessEnv, event: Record<string, any> | undefined): boolean {
  if (env[liveTestCiUntrustedForkEnv] === "1") return true;
  const pullRequest = event?.pull_request;
  if (!pullRequest && env.GITHUB_EVENT_NAME !== "pull_request") return false;
  if (pullRequest?.head?.repo?.fork === true) return true;

  const baseRepo = pullRequest?.base?.repo?.full_name ?? event?.repository?.full_name ?? env.GITHUB_REPOSITORY;
  const headRepo = pullRequest?.head?.repo?.full_name ?? env.GITHUB_HEAD_REPO_FULL_NAME;
  return Boolean(baseRepo && headRepo && baseRepo !== headRepo);
}

function liveTestCiSafety(env: NodeJS.ProcessEnv): { ci: boolean; optedIn: boolean; untrustedFork: boolean } {
  const ci = env.CI === "true" || env.GITHUB_ACTIONS === "true";
  if (!ci) return { ci: false, optedIn: true, untrustedFork: false };
  const event = readGitHubEvent(env);
  const labels = githubEventLabels(env, event);
  return {
    ci: true,
    optedIn: env[liveTestCiOptInEnv] === "1" || labels.includes(liveTestCiLabel),
    untrustedFork: githubEventIsUntrustedFork(env, event)
  };
}

function liveTestCiNotes(ciSafety: { ci: boolean; optedIn: boolean; untrustedFork: boolean }): string[] {
  if (!ciSafety.ci) return [];
  if (ciSafety.untrustedFork) return ["Live tests are disabled for untrusted fork pull requests."];
  if (!ciSafety.optedIn) return [`Set ${liveTestCiOptInEnv}=1 or apply the ${liveTestCiLabel} label before running live tests in CI.`];
  return [];
}

function liveTestCiFields(ciSafety: {
  ci: boolean;
  optedIn: boolean;
  untrustedFork: boolean;
}): Pick<ProviderVerificationEntry, "missingCiOptInEnv" | "ciOptInEnv" | "ciOptInLabel" | "ciUntrustedFork"> {
  if (!ciSafety.ci) return {};
  return {
    missingCiOptInEnv: ciSafety.optedIn || ciSafety.untrustedFork ? [] : [liveTestCiOptInEnv],
    ciOptInEnv: liveTestCiOptInEnv,
    ciOptInLabel: liveTestCiLabel,
    ciUntrustedFork: ciSafety.untrustedFork
  };
}

function livePlanRequirementDiagnostic(
  plan: LiveTestPlan,
  env: NodeJS.ProcessEnv
): Omit<ProviderVerificationEntry, "provider" | "status" | "testPath" | "safeCommands" | "notes" | "liveTestEnabled"> {
  const required = plan.requiredEnv.filter((name) => name !== "CAPSULE_LIVE_TESTS");
  const configuredEnv = required.flatMap((name) => configuredCredentialNames(name, plan.aliases, env));
  const missingEnv = required.filter((name) => configuredCredentialNames(name, plan.aliases, env).length === 0);
  return {
    configuredEnv,
    missingEnv,
    requiredEnv: required.flatMap((name) => [name, ...(plan.aliases?.[name] ?? [])])
  };
}

function livePlanResourceLimit(plan: LiveTestPlan, env: NodeJS.ProcessEnv): LiveEnvironmentValidationEntry["resourceLimit"] {
  if (plan.costRisk !== "billable") return undefined;
  const resourceEnv = plan.maxResourceCountEnv ?? liveTestMaxResourcesEnv;
  const required = plan.maxResourceCount ?? 1;
  const raw = env[resourceEnv];
  const configured = raw === undefined ? undefined : Number(raw);
  const satisfied = configured !== undefined && Number.isSafeInteger(configured) && configured >= required;
  return { env: resourceEnv, required, configured, satisfied };
}

export async function createProviderVerificationReport(
  options: { env?: NodeJS.ProcessEnv; provider?: string; dockerCheck?: () => Promise<boolean> } = {}
): Promise<ProviderVerificationReport> {
  const env = options.env ?? process.env;
  const plans = options.provider === "docker" ? [] : liveTestCommandPlan(options.provider).filter((plan) => plan.provider !== "docker");
  const providers: ProviderVerificationEntry[] = [];

  if (!options.provider || options.provider === "docker") {
    const dockerOk = await (options.dockerCheck ?? dockerAvailableLazy)();
    providers.push({
      provider: "docker",
      status: dockerOk ? "passed" : "unavailable",
      liveTestEnabled: true,
      configuredEnv: [],
      missingEnv: [],
      requiredEnv: [],
      safeCommands: ["pnpm vitest run packages/docker/src/docker.test.ts"],
      notes: [
        dockerOk
          ? "Docker daemon is available for local Docker adapter tests."
          : "Docker daemon is unavailable; Docker adapter live paths cannot run on this machine."
      ]
    });
  }

  for (const plan of plans) {
    const diagnostic = livePlanRequirementDiagnostic(plan, env);
    const liveTestEnabled = env.CAPSULE_LIVE_TESTS === "1";
    const quarantineActive = livePlanQuarantineActive(plan, env);
    const ciSafety = liveTestCiSafety(env);
    const ciBlocked = ciSafety.ci && (!ciSafety.optedIn || ciSafety.untrustedFork);
    providers.push({
      provider: plan.provider,
      status: ciBlocked ? "blocked" : quarantineActive ? "quarantined" : diagnostic.missingEnv.length === 0 ? "ready" : "missing",
      liveTestEnabled,
      ...diagnostic,
      testPath: plan.testPath,
      safeCommands: plan.safeCommands,
      notes: [
        ...plan.notes,
        ...liveTestCiNotes(ciSafety),
        ...(plan.quarantine ? [livePlanQuarantineNote(plan.quarantine)] : []),
        ...(liveTestEnabled ? [] : ["Set CAPSULE_LIVE_TESTS=1 before running the safe command."])
      ],
      ...(ciSafety.ci && env[liveTestCiOptInEnv] === "1" ? { configuredEnv: [...diagnostic.configuredEnv, liveTestCiOptInEnv] } : {}),
      ...liveTestCiFields(ciSafety),
      ...(plan.quarantine
        ? {
            quarantine: plan.quarantine,
            quarantineRevalidationEnv: liveTestFlakyRevalidationEnv
          }
        : {})
    });
  }

  return { providers };
}

export function createLiveEnvironmentValidationReport(
  options: { env?: NodeJS.ProcessEnv; provider?: string; plans?: LiveTestPlan[] } = {}
): LiveEnvironmentValidationReport {
  const env = options.env ?? process.env;
  const plans = liveTestCommandPlan(options.provider, options.plans);
  const providers = plans.map((plan): LiveEnvironmentValidationEntry => {
    const diagnostic = livePlanRequirementDiagnostic(plan, env);
    const liveTestEnabled = env.CAPSULE_LIVE_TESTS === "1";
    const quarantineActive = livePlanQuarantineActive(plan, env);
    const ciSafety = liveTestCiSafety(env);
    const ciBlocked = ciSafety.ci && (!ciSafety.optedIn || ciSafety.untrustedFork);
    const costEnv = plan.costAcknowledgementEnv;
    const costAcknowledged = costEnv ? env[costEnv] === "1" : true;
    const missingCostEnv = costEnv && !costAcknowledged ? [costEnv] : [];
    const resourceLimit = livePlanResourceLimit(plan, env);
    const missingResourceLimitEnv = resourceLimit && !resourceLimit.satisfied ? [resourceLimit.env] : [];
    const ready = !ciBlocked && liveTestEnabled && diagnostic.missingEnv.length === 0 && missingCostEnv.length === 0 && missingResourceLimitEnv.length === 0;
    return {
      provider: plan.provider,
      status: ciBlocked ? "blocked" : quarantineActive ? "quarantined" : ready ? "ready" : "blocked",
      liveTestEnabled,
      costRisk: plan.costRisk,
      costAcknowledged,
      resourceLimit,
      configuredEnv: [
        ...(liveTestEnabled ? ["CAPSULE_LIVE_TESTS"] : []),
        ...diagnostic.configuredEnv,
        ...(costEnv && costAcknowledged ? [costEnv] : []),
        ...(resourceLimit?.satisfied ? [resourceLimit.env] : []),
        ...(ciSafety.ci && env[liveTestCiOptInEnv] === "1" ? [liveTestCiOptInEnv] : []),
        ...(plan.quarantine && env[liveTestFlakyRevalidationEnv] === "1" ? [liveTestFlakyRevalidationEnv] : [])
      ],
      missingEnv: liveTestEnabled ? diagnostic.missingEnv : ["CAPSULE_LIVE_TESTS", ...diagnostic.missingEnv],
      missingCostEnv,
      missingResourceLimitEnv,
      requiredEnv: plan.requiredEnv.flatMap((name) => [name, ...(plan.aliases?.[name] ?? [])]),
      testPath: plan.testPath,
      safeCommands: plan.safeCommands,
      notes: [
        ...plan.notes,
        ...liveTestCiNotes(ciSafety),
        ...(plan.quarantine ? [livePlanQuarantineNote(plan.quarantine)] : []),
        ...(liveTestEnabled ? [] : ["Set CAPSULE_LIVE_TESTS=1 before running the safe command."]),
        ...(missingCostEnv.length > 0 ? [`Set ${missingCostEnv[0]}=1 to acknowledge billable or side-effecting live provider work.`] : []),
        ...(missingResourceLimitEnv.length > 0
          ? [`Set ${missingResourceLimitEnv[0]} to a positive integer >= ${resourceLimit?.required ?? 1} before running billable live provider work.`]
          : [])
      ],
      ...liveTestCiFields(ciSafety),
      ...(plan.quarantine
        ? {
            quarantine: plan.quarantine,
            quarantineRevalidationEnv: liveTestFlakyRevalidationEnv
          }
        : {})
    };
  });
  return { providers };
}

export function classifyProvider(provider: string, service: string): ClassifyProviderServiceResult {
  return classifyProviderService({ provider, service });
}

function toPackageSegment(provider: string): string {
  const segment = provider
    .trim()
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  if (!segment) {
    throw usageError("Provider name must contain at least one alphanumeric character.");
  }
  return segment;
}

function toFactoryName(provider: string): string {
  const segment = toPackageSegment(provider);
  const name = segment.replace(/-([a-z0-9])/g, (_, char: string) => char.toUpperCase());
  return /^[a-z]/.test(name) ? name : `adapter${name[0]!.toUpperCase()}${name.slice(1)}`;
}

function toTypeName(factoryName: string): string {
  return `${factoryName[0]!.toUpperCase()}${factoryName.slice(1)}`;
}

function assertScaffoldDomains(domains: string[]): AdapterScaffoldDomain[] {
  if (domains.length === 0) {
    throw usageError(`Missing --domain. Supported domains: ${adapterScaffoldDomains.join(", ")}`, "missing_value");
  }
  return domains.map((domain) => {
    if (!(adapterScaffoldDomains as readonly string[]).includes(domain)) {
      throw usageError(`Unknown adapter domain "${domain}". Supported domains: ${adapterScaffoldDomains.join(", ")}`);
    }
    return domain as AdapterScaffoldDomain;
  });
}

function capabilityMapForDomains(domains: AdapterScaffoldDomain[]): string {
  const entries: Record<AdapterScaffoldDomain, string> = {
    sandbox: `  sandbox: {
    create: "unsupported",
    exec: "unsupported",
    fileRead: "unsupported",
    fileWrite: "unsupported",
    fileList: "unsupported",
    destroy: "unsupported"
  }`,
    job: `  job: {
    run: "unsupported",
    status: "unsupported",
    cancel: "unsupported",
    logs: "unsupported",
    artifacts: "unsupported",
    timeout: "unsupported",
    env: "unsupported"
  }`,
    service: `  service: {
    deploy: "unsupported",
    update: "unsupported",
    delete: "unsupported",
    status: "unsupported",
    logs: "unsupported",
    url: "unsupported"
  }`,
    edge: `  edge: {
    deploy: "unsupported",
    rollback: "unsupported",
    routes: "unsupported"
  }`,
    database: `  database: {
    branchCreate: "unsupported",
    branchDelete: "unsupported",
    connectionString: "unsupported"
  }`,
    preview: `  preview: {
    create: "unsupported",
    destroy: "unsupported",
    status: "unsupported",
    logs: "unsupported",
    urls: "unsupported"
  }`,
    machine: `  machine: {
    create: "unsupported",
    exec: "unsupported",
    start: "unsupported",
    stop: "unsupported",
    destroy: "unsupported"
  }`
  };
  return `{\n${domains.map((domain) => entries[domain]).join(",\n")}\n}`;
}

export function createAdapterScaffoldPlan(options: { provider: string; domains: string[]; outDir?: string }): AdapterScaffoldPlan {
  const segment = toPackageSegment(options.provider);
  const factoryName = toFactoryName(segment);
  const typeName = toTypeName(factoryName);
  const packageName = `@capsule-sdk/${segment}`;
  const domains = assertScaffoldDomains(options.domains);
  const packageDir = join(options.outDir ?? "packages", `adapter-${segment}`);
  const capabilities = capabilityMapForDomains(domains);
  const files: AdapterScaffoldFile[] = [
    {
      path: join(packageDir, "package.json"),
      content: `${JSON.stringify(
        {
          name: packageName,
          version: "0.1.0",
          type: "module",
          main: "./dist/index.js",
          types: "./dist/index.d.ts",
          exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
          scripts: {
            build: "tsup src/index.ts --format esm && tsc -p tsconfig.json --emitDeclarationOnly",
            typecheck: "tsc -p tsconfig.json --noEmit"
          },
          dependencies: { "@capsule-sdk/core": "workspace:*" },
          devDependencies: { tsup: "^8.5.0", typescript: "^5.9.3", vitest: "^4.1.6" },
          publishConfig: { access: "public" },
          files: ["dist"],
          description: `Capsule adapter scaffold for ${segment}.`,
          license: "MIT",
          engines: { node: ">=22" }
        },
        null,
        2
      )}\n`
    },
    {
      path: join(packageDir, "tsconfig.json"),
      content: `{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "composite": true,
    "rootDir": "src",
    "outDir": "dist"
  },
  "references": [{ "path": "../core" }],
  "include": ["src"]
}
`
    },
    {
      path: join(packageDir, "src/index.ts"),
      content: `export * from "./${segment}-adapter.js";
`
    },
    {
      path: join(packageDir, `src/${segment}-adapter.ts`),
      content: `import type { CapsuleAdapter, CapabilityMap } from "@capsule-sdk/core";

export interface ${typeName}AdapterOptions {
  raw?: unknown;
}

export const ${factoryName}Capabilities: CapabilityMap = ${capabilities};

export function ${factoryName}(options: ${typeName}AdapterOptions = {}): CapsuleAdapter {
  return {
    name: "${segment}",
    provider: "${segment}",
    capabilities: ${factoryName}Capabilities,
    raw: options.raw
  };
}
`
    },
    {
      path: join(packageDir, `src/${segment}.test.ts`),
      content: `import { describe, expect, test } from "vitest";
import { Capsule, runCapsuleAdapterContract } from "@capsule-sdk/core";
import { ${factoryName}, ${factoryName}Capabilities } from "./index.js";

describe("${segment} adapter", () => {
  test("passes the guard-only adapter contract checks for declared unsupported capabilities", async () => {
    await runCapsuleAdapterContract(${factoryName}(), { domains: ${JSON.stringify(domains)} });
  });

  test("starts with explicit unsupported support levels", () => {
    const capsule = new Capsule({ adapter: ${factoryName}() });
    expect(capsule.capabilities()).toEqual(${factoryName}Capabilities);
  });
});
`
    }
  ];
  return { provider: segment, packageName, factoryName, packageDir, domains, files };
}

function adapterPackageName(adapter: string): string {
  if (adapter.startsWith("mock-")) {
    return "@capsule-sdk/mock";
  }
  return `@capsule-sdk/${toPackageSegment(adapter)}`;
}

export function createProjectInitPlan(options: { adapter?: string; outDir?: string } = {}): ProjectInitPlan {
  const adapter = options.adapter ?? "docker";
  const outDir = options.outDir ?? ".";
  const config = {
    $schema: "https://capsule.dev/schemas/capsule.config.schema.json",
    adapter,
    policyFile: "capsule.policy.json",
    receipts: {
      enabled: true,
      path: ".capsule/receipts.jsonl"
    }
  };
  const policy: CapsulePolicy = {
    network: { mode: "none" },
    secrets: {
      allowed: [],
      redactFromLogs: true,
      redactionProfile: "strict"
    },
    limits: {
      timeoutMs: 60_000,
      maxStdoutBytes: 1_048_576,
      maxStderrBytes: 1_048_576
    },
    ttl: {
      maxMs: 86_400_000
    }
  };
  return {
    adapter,
    outDir,
    files: [
      {
        path: join(outDir, "capsule.config.json"),
        content: `${JSON.stringify(config, null, 2)}\n`
      },
      {
        path: join(outDir, "capsule.policy.json"),
        content: `${JSON.stringify(policy, null, 2)}\n`
      }
    ],
    installHint: `pnpm add @capsule-sdk/core ${adapterPackageName(adapter)}`,
    notes: [
      "No secrets were written; configure provider credentials through environment variables or provider-native auth.",
      "The scaffolded policy sets secrets.allowed to [], which denies every environment key by default; add keys to secrets.allowed in capsule.policy.json to permit them.",
      "capsule.config.json is auto-applied from the working directory; explicit flags such as --adapter, --receipt-file, and --policy-file override its values."
    ]
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function writeAdapterScaffold(plan: AdapterScaffoldPlan, options: { force?: boolean } = {}): Promise<AdapterScaffoldPlan> {
  for (const file of plan.files) {
    if (!options.force && (await exists(file.path))) {
      throw new Error(`Refusing to overwrite ${file.path}. Re-run with --force to replace scaffold files.`);
    }
  }
  for (const file of plan.files) {
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(file.path, file.content, "utf8");
  }
  return plan;
}

export async function writeProjectInitFiles(plan: ProjectInitPlan, options: { force?: boolean } = {}): Promise<ProjectInitPlan> {
  for (const file of plan.files) {
    if (!options.force && (await exists(file.path))) {
      throw new Error(`Refusing to overwrite ${file.path}. Re-run with --force to replace project init files.`);
    }
  }
  for (const file of plan.files) {
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(file.path, file.content, "utf8");
  }
  return plan;
}

const localDockerExampleIds = new Set(["sandbox-docker"]);
const noProviderExampleIds = new Set(["provider-presets"]);
const liveProviderCredentialEnv = [
  "CAPSULE_LIVE_TESTS",
  "E2B_API_KEY",
  "NEON_API_KEY",
  "NEON_PROJECT_ID",
  "VERCEL_TOKEN",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_RUN_LOCATION",
  "GOOGLE_OAUTH_ACCESS_TOKEN"
];

function exampleId(packageName: string): string {
  return packageName.replace(/^@capsule-sdk\/example-/, "");
}

function exampleCredentialMode(id: string): ExampleCredentialMode {
  if (localDockerExampleIds.has(id)) return "local-docker";
  if (noProviderExampleIds.has(id)) return "no-provider";
  return "mock";
}

function exampleNotes(mode: ExampleCredentialMode): string[] {
  if (mode === "local-docker") {
    return ["Requires a local Docker daemon and may pull container images."];
  }
  if (mode === "no-provider") {
    return ["Does not call provider APIs."];
  }
  return ["Runs in mock mode without provider credentials; live-provider opt-in is disabled by the CLI runner."];
}

export async function createExamplesReport(options: { workspaceRoot?: string } = {}): Promise<ExamplesReport> {
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const examplesDir = join(workspaceRoot, "examples");
  let entries;
  try {
    entries = await readdir(examplesDir, { withFileTypes: true });
  } catch {
    return { examples: [] };
  }

  const examples = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const packageDir = join(examplesDir, entry.name);
        const pkg = await readJsonFile(join(packageDir, "package.json"));
        if (!pkg?.name || !pkg.scripts?.start) return undefined;
        const id = exampleId(pkg.name);
        const credentialMode = exampleCredentialMode(id);
        return {
          id,
          packageName: pkg.name,
          directory: join("examples", entry.name),
          command: ["pnpm", "--filter", pkg.name, "start"],
          credentialMode,
          runnableWithoutCredentials: credentialMode !== "local-docker",
          notes: exampleNotes(credentialMode)
        };
      })
  );

  return {
    examples: examples.filter((example): example is RunnableExample => Boolean(example)).sort((left, right) => left.id.localeCompare(right.id))
  };
}

function credentialFreeExampleEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const name of liveProviderCredentialEnv) {
    delete next[name];
  }
  return next;
}

function defaultExampleRunner(command: string, args: string[], options: ExampleRunnerOptions): ExampleRunnerResult {
  return spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8"
  });
}

function errorText(error: unknown): string | undefined {
  if (error === undefined) return undefined;
  return error instanceof Error ? error.message : String(error);
}

export async function runExampleCommand(
  id: string,
  options: {
    workspaceRoot?: string;
    dryRun?: boolean;
    env?: NodeJS.ProcessEnv;
    runner?: (command: string, args: string[], options: ExampleRunnerOptions) => ExampleRunnerResult;
  } = {}
): Promise<RunExampleReport> {
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const report = await createExamplesReport({ workspaceRoot });
  const example = report.examples.find((entry) => entry.id === id || entry.packageName === id);
  if (!example) {
    throw usageError(`Unknown example "${id}". Run "capsule examples list" to inspect available examples.`);
  }
  if (!example.runnableWithoutCredentials) {
    throw new Error(`Example "${example.id}" requires local Docker and is not runnable by the credential-free examples command.`);
  }
  if (options.dryRun) {
    return {
      status: "planned",
      example,
      command: example.command
    };
  }

  const [command, ...args] = example.command;
  const result = (options.runner ?? defaultExampleRunner)(command!, args, {
    cwd: workspaceRoot,
    env: credentialFreeExampleEnv(options.env)
  });
  const exitCode = result.status ?? 1;
  return {
    status: exitCode === 0 ? "passed" : "failed",
    example,
    command: example.command,
    exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    error: errorText(result.error)
  };
}

async function createCapsuleForCapabilityInspection(provider: string): Promise<Capsule> {
  if (provider === "ecs") {
    return await createCapsule({
      adapter: provider,
      cluster: "capability-inspection",
      taskDefinition: "capability-inspection:1",
      containerName: "main",
      rest: []
    });
  }
  return await createCapsule({ adapter: provider, rest: [] });
}

function assertComparableProvider(provider: string): void {
  if (!(comparableProviders as readonly string[]).includes(provider)) {
    throw usageError(`Unknown provider "${provider}". Comparable providers: ${completionComparableProviders.join(", ")}`);
  }
}

interface CapsuleConfigFile {
  adapter?: string;
  policyFile?: string;
  receipts?: {
    enabled?: boolean;
    path?: string;
  };
}

// Pure and testable: fills adapter, receipt-file, and policy-file from capsule.config.json only
// when the matching flag was not passed, so explicit flags always win over the config file.
export function applyCapsuleConfig(parsed: ParsedArgs, config: CapsuleConfigFile | undefined): ParsedArgs {
  if (!config) {
    return parsed;
  }
  assertCapsuleConfigShape(config);
  const resolved: ParsedArgs = { ...parsed };
  if (resolved.adapter === undefined && typeof config.adapter === "string") {
    resolved.adapter = canonicalAdapterName(config.adapter);
    resolved.adapterSource = "config";
  }
  if (resolved.policyFile === undefined && typeof config.policyFile === "string") {
    resolved.policyFile = config.policyFile;
    resolved.policyFileSource = "config";
  }
  if (resolved.receiptFile === undefined && config.receipts?.enabled !== false && typeof config.receipts?.path === "string") {
    resolved.receiptFile = config.receipts.path;
  }
  return resolved;
}

// Fails closed on a present but wrongly typed field. Dropping it would silently turn, for example,
// policyFile: ["capsule.policy.json"] into "no policy" or adapter: {"name": "e2b"} into the docker
// default on the local host. Null is not an omission either: only a missing key means "not configured".
function assertCapsuleConfigShape(config: CapsuleConfigFile): void {
  const record = config as unknown as Record<string, unknown>;
  for (const key of ["adapter", "policyFile"] as const) {
    if (Object.hasOwn(record, key) && typeof record[key] !== "string") {
      throw invalidConfig(`capsule.config.json ${key} must be a string when present.`);
    }
  }
  if (!Object.hasOwn(record, "receipts")) {
    return;
  }
  const receipts = assertJsonObject(record.receipts, "capsule.config.json receipts");
  if (Object.hasOwn(receipts, "enabled") && typeof receipts.enabled !== "boolean") {
    throw invalidConfig("capsule.config.json receipts.enabled must be a boolean when present.");
  }
  if (Object.hasOwn(receipts, "path") && typeof receipts.path !== "string") {
    throw invalidConfig("capsule.config.json receipts.path must be a string when present.");
  }
}

// Only a missing file means "no config". Any other read failure (EACCES, EISDIR, ...) is surfaced, since
// treating an unreadable config as absent would silently drop its adapter and policy selection.
async function readCapsuleConfigFile(cwd: string = process.cwd()): Promise<CapsuleConfigFile | undefined> {
  const path = join(cwd, "capsule.config.json");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return undefined;
    }
    throw new Error(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const config = assertJsonObject(parseJsonText(text, "capsule.config.json"), "capsule.config.json") as CapsuleConfigFile;
  assertCapsuleConfigShape(config);
  return config;
}

const defaultExecutionAdapter = "docker";

function executionAdapterNames(): string[] {
  return [...comparableProviders, ...Object.keys(mockAdapterFactories)];
}

// Fails closed: only an omitted adapter selection falls back to the documented docker default. An
// explicit flag, config, or preview adapter name that Capsule does not know is rejected before any
// provider client is constructed, so a typo can never silently run work on the local host.
function resolveExecutionAdapterName(parsed: ParsedArgs): string {
  if (parsed.adapter === undefined) {
    return defaultExecutionAdapter;
  }
  if (!executionAdapterNames().includes(parsed.adapter)) {
    const shown = parsed.adapter.length > 64 ? `${parsed.adapter.slice(0, 64)}...` : parsed.adapter;
    throw usageError(
      `Unknown adapter ${JSON.stringify(shown)} (from ${adapterSelectionSourceLabels[parsed.adapterSource ?? "flag"]}). Valid adapters: ${completionAdapters.join(", ")}.`,
      "unknown_adapter"
    );
  }
  return parsed.adapter;
}

async function createAdapter(parsed: ParsedArgs): Promise<CapsuleAdapter> {
  const adapterName = resolveExecutionAdapterName(parsed);
  const mockFactory = mockAdapterFactories[adapterName];
  if (!mockFactory && !isProviderAdapterName(adapterName)) {
    throw new Error(`Adapter "${adapterName}" has no execution factory.`);
  }
  return mockFactory ? mockFactory() : await loadProviderAdapter(adapterName as (typeof providerAdapterNames)[number], parsed);
}

async function createCapsule(parsed: ParsedArgs, policy?: CapsulePolicy, adapter?: CapsuleAdapter, owner?: { job: string }): Promise<Capsule> {
  const receiptStore = parsed.receiptFile ? jsonlReceiptStore(parsed.receiptFile) : undefined;
  return new Capsule({ adapter: adapter ?? (await createAdapter(parsed)), policy, receipts: true, receiptStore, owner });
}

/**
 * A Capsule for a command that creates something. When the adapter can list what it labelled, the run
 * holds a job lease, written before any provider call, and every create carries the job's labels, so a
 * run killed mid-create leaves a residual `capsule gc` can find.
 */
async function withOwnedCapsule(parsed: ParsedArgs, work: (capsule: Capsule) => Promise<void>): Promise<void> {
  const policy = await loadEffectivePolicy(parsed);
  const adapter = await createAdapter(parsed);
  await withJobLease(adapter, async (owner) => work(await createCapsule(parsed, policy, adapter, owner)));
}

// One table for the scan and the removal. Outcome is empty before removal and for what gc keeps (live or unknown owner).
function formatGc(adapter: string, entries: Array<Pick<GcResult, "resource" | "verdict"> & { outcome?: string; detail?: string }>): string {
  const rows = entries.map(({ resource, verdict, outcome = "", detail }) =>
    [`${resource.kind} ${resource.id.slice(0, 12)}`, resource.job ?? "-", verdict, detail ? `${outcome}: ${detail}` : outcome].map(printable)
  );
  return `${adapter}: ${rows.length} labelled\n${formatTable(["Resource", "Job", "Owner", "Outcome"], rows)}`;
}

async function runGc(parsed: ParsedArgs, modes: Modes, command: string[]): Promise<void> {
  const capsule = await createCapsule(parsed, await loadEffectivePolicy(parsed));
  const leases = new JobLeases(defaultLeaseDir());
  const { liveness } = leases;
  // A finished job with nothing listed (failed before its create, or everything removed) has no lease left to keep.
  const prune = (adapter: string) =>
    leases.prune(adapter, async () => {
      const listed = await capsule.gc.scan({ liveness });
      return [...listed.residuals, ...listed.kept].map((entry) => entry.resource);
    });
  const scan = await capsule.gc.scan({ liveness });
  const table = formatGc(scan.adapter, [...scan.residuals, ...scan.kept]);
  if (parsed.dryRun) return printReport(parsed, scan, table);
  if (scan.residuals.length === 0) {
    await prune(scan.adapter);
    return printReport(parsed, scan, table);
  }
  if (!modes.json) process.stderr.write(`${table}\n`);
  await confirm(modes, `Remove ${scan.residuals.length} residual(s) on ${scan.adapter}?`, parsed.yes, command);
  // The confirmation covers what the user saw: one fresh grant per resource shown, none for anything else.
  const report = await capsule.gc.remove({
    liveness,
    reason: parsed.reason,
    approve: consentApprovals(
      scan.residuals.map((entry) => entry.resource.id),
      { approver: "capsule gc", reason: parsed.reason }
    )
  });
  await prune(report.adapter);
  printReport(parsed, report, formatGc(report.adapter, [...report.results, ...report.kept]));
  if (report.results.some((result) => result.outcome !== "removed" && result.outcome !== "skipped")) {
    throw new CliError("cleanup_failed", "Some residuals were not removed.");
  }
}

const neonCommandAdapters = new Set(["neon", "mock-neon"]);

// Dedicated `capsule neon ...` commands bind to Neon. Precedence: an explicit --adapter flag wins over
// capsule.config.json, and whichever one is present must name a Neon adapter (neon or mock-neon); a
// contradictory selection is rejected rather than silently rerouted. With no selection, Neon is used.
function selectNeonCommandAdapter(parsed: ParsedArgs): ParsedArgs {
  if (parsed.adapter === undefined) {
    return { ...parsed, adapter: "neon" };
  }
  if (neonCommandAdapters.has(parsed.adapter)) {
    return parsed;
  }
  const source = adapterSelectionSourceLabels[parsed.adapterSource ?? "flag"];
  const shown = parsed.adapter.length > 64 ? `${parsed.adapter.slice(0, 64)}...` : parsed.adapter;
  throw usageError(
    `neon commands require the neon adapter, but ${source} selects ${JSON.stringify(shown)}. Pass --adapter neon (or mock-neon), or remove the conflicting selection.`
  );
}

function requireCapability(capsule: Capsule, adapter: string | undefined, path: CapabilityPath): void {
  if (!capsule.supports(path)) {
    const adapterName = adapter ?? capsule.adapterName();
    const explanation = explainSupportLevel(capsule.capabilities(), path);
    throw new CliError(
      "unsupported_capability",
      `${adapterName} does not support ${path}. ${explanation.guidance} Docs: ${capabilityModelDocsUrl}. ${unsupportedCapabilitySafeRetryGuidance}`,
      {
        next: ["capsule", "capabilities", "--adapter", adapterName, "--explain"]
      }
    );
  }
}

async function requireServiceDeployProfile(adapter: string | undefined) {
  const profile = serviceDeployProfile(adapter);
  if (profile) return profile.load();
  throw usageError(`Select a deploy configuration adapter with --adapter. Supported adapters: ${serviceDeployProfileAdapters.join(", ")}.`);
}

async function readOperationConfig<T>(path: string, label: string, parseConfig: (value: unknown) => T): Promise<T> {
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    throw invalidConfig(`Could not read ${label} (${error.code ?? "read failed"}).`);
  });
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    throw invalidConfig(`${label} is not valid JSON.`);
  }
  try {
    return parseConfig(config);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw invalidConfig(error.message);
  }
}

async function sandboxConfigProfile(adapter: string | undefined) {
  if (adapter === "e2b") {
    const { e2bSandboxConfigSchema, parseE2BSandboxConfig } = await import("@capsule-sdk/e2b");
    return { schema: e2bSandboxConfigSchema, parse: parseE2BSandboxConfig };
  }
  const { dockerSandboxConfigSchema, parseDockerSandboxConfig } = await import("@capsule-sdk/docker");
  const provider = adapter === "daytona" ? "Daytona" : adapter === "modal" ? "Modal" : undefined;
  const schema = provider ? { ...dockerSandboxConfigSchema, title: `${provider} one-shot sandbox config` } : dockerSandboxConfigSchema;
  return { schema, parse: parseDockerSandboxConfig };
}

async function runEmulateCommand(parsed: ParsedArgs): Promise<void> {
  const provider = parsed.provider;
  if (provider !== undefined && !isEmulationProvider(provider)) {
    throw usageError(`Unknown emulation provider "${provider}".`, "invalid_arguments", { next: ["capsule", "emulate", "list"] });
  }

  if (parsed.rest[0] === "list") {
    const report = emulationCatalog(provider);
    const rows = report.providers.map((entry) => [
      entry.provider,
      entry.operations.join(", "),
      entry.providerHttpOperations.join(", "),
      entry.evidence.runtime
    ]);
    printReport(parsed, report, formatTable(["Provider", "Model operations", "Provider HTTP operations", "Runtime"], rows));
    return;
  }

  if (provider === undefined) {
    throw usageError("Missing --provider.", "missing_value", { next: ["capsule", "emulate", "list"] });
  }
  const mode = parsed.mode ?? "model";
  if (!Object.hasOwn(emulationModes, mode)) {
    throw usageError(`Unknown emulation mode "${mode}". Use model, provider-http, or runtime.`);
  }
  if (mode === "runtime") {
    throw new CliError("unsupported_capability", `${provider} has no ${mode} scenario.`, {
      next: ["capsule", "emulate", "list", "--provider", provider]
    });
  }
  if (mode === "provider-http") {
    const { runIsolatedProviderHttp } = await import("./emulate-http.js");
    printJson(await runIsolatedProviderHttp(provider));
    return;
  }
  const { runModelScenario } = await import("./emulate-model.js");
  printJson(await runModelScenario(provider));
}

export function cliVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

export async function main(argv: string[]): Promise<void> {
  const line = parse(argv);
  const modes = resolveModes(line);
  // --help wins over --version when both are given.
  if (line.version && !line.help) {
    if (line.json) printJson({ version: cliVersion() });
    else console.log(cliVersion());
    return;
  }
  if (line.help || line.command === undefined || line.command === "help") {
    const topic = line.command === "help" ? line.positionals?.[0] : line.command;
    if (topic !== undefined && !commandSpecs[topic]) {
      throw usageError(`Unknown command "${topic}".`, "unknown_command", { hint: "Run capsule --help for commands." });
    }
    console.log(helpText(topic === "help" ? undefined : topic));
    return;
  }
  if (line.command === "service" && line.rest[0] === "schema") {
    printJson((await requireServiceDeployProfile(line.adapter)).schema);
    return;
  }
  if (line.command === "sandbox" && line.rest[0] === "schema") {
    printJson((await sandboxConfigProfile(line.adapter)).schema);
    return;
  }
  if (line.command === "job" && line.rest[0] === "schema") {
    const schema =
      line.adapter === "lambda"
        ? (await import("./lambda-job-config.js")).lambdaJobConfigSchema
        : (await import("@capsule-sdk/kubernetes")).kubernetesJobConfigSchema;
    printJson(schema);
    return;
  }
  if (line.command === "machine" && line.rest[0] === "schema") {
    const { machineCreateConfigProfile } = await import("./machine-create-config.js");
    printJson(machineCreateConfigProfile(line.adapter!).schema);
    return;
  }
  if (line.command === "edge" && isEdgeSchema(line.name, line.positionals?.[0])) {
    const { edgeDeployConfigProfile } = await import("./edge-deploy-config.js");
    printJson(edgeDeployConfigProfile(line.adapter === "cloudflare" ? "cloudflare" : "vercel").schema);
    return;
  }
  if (line.command === "neon" && line.rest[0] === "schema") {
    selectNeonCommandAdapter(line);
    const { neonBranchCreateConfigSchema } = await import("./neon-branch-config.js");
    printJson(neonBranchCreateConfigSchema);
    return;
  }
  if (line.command === "adapter" && line.rest[0] === "namespaces") {
    printReport(
      line,
      { targets: cloudAdapterTargets },
      formatTable(
        ["Target", "CLI name", "SDK package"],
        cloudAdapterTargets.map(({ target, adapter, sdkPackage, cli }) => [target, cli ? adapter : "SDK only", sdkPackage])
      )
    );
    return;
  }
  if (line.command === "emulate") {
    await runEmulateCommand(line);
    return;
  }
  // Only a doctor run reports a broken capsule.config.json instead of failing on it.
  let configError: CliError | undefined;
  const config = await readCapsuleConfigFile().catch((error: unknown) => {
    if (line.command !== "doctor") throw error;
    configError = toCliError(error);
    return undefined;
  });
  const parsed = applyCapsuleConfig(line, config);
  if (parsed.adapter !== undefined) {
    const sdkTarget = cloudAdapterTargets.find((entry) => !entry.cli && entry.target === parsed.adapter);
    if (sdkTarget) {
      throw usageError(`Adapter "${sdkTarget.target}" is SDK-only. Use ${sdkTarget.sdkPackage}.`, "unknown_adapter");
    }
  }
  const command = ["capsule", ...argv];

  switch (parsed.command) {
    case "completion": {
      const shell = parsed.rest[0];
      if (!isShellCompletionTarget(shell)) {
        throw usageError(`Unsupported shell "${shell ?? ""}". Supported shells: ${completionShells.join(", ")}.`);
      }
      console.log(createShellCompletionScript(shell));
      return;
    }
    case "neon": {
      let spec: CreateDatabaseBranchSpec | undefined;
      if (parsed.configFile !== undefined) {
        const { parseNeonBranchCreateConfig } = await import("./neon-branch-config.js");
        spec = await readOperationConfig(parsed.configFile, "Neon branch create config", parseNeonBranchCreateConfig);
      }
      const capsule = await createCapsule(selectNeonCommandAdapter(parsed), await loadEffectivePolicy(parsed));
      const action = parsed.rest[0];
      const project = spec?.project ?? parsed.project;
      if (!project) {
        throw usageError("Missing --project.", "missing_value");
      }
      if (action === "branch-create") {
        const name = spec?.name ?? parsed.name;
        if (!name) {
          throw usageError("Missing --name.", "missing_value");
        }
        const branch = await capsule.database.branch.create(spec ?? { project, name, parent: parsed.parent });
        printJson({ ...branch, connectionString: branch.connectionString ? "[REDACTED]" : undefined });
        return;
      }
      if (action === "branch-delete") {
        if (!parsed.branchId) {
          throw usageError("Missing --branch-id.", "missing_value");
        }
        await confirm(modes, `Delete Neon branch ${parsed.branchId} in project ${project}${parsed.hardDelete ? " permanently" : ""}?`, parsed.yes, command);
        const deleted = await capsule.database.branch.delete({ project, branchId: parsed.branchId, hardDelete: parsed.hardDelete });
        printJson(deleted);
        return;
      }
      throw usageError("Unknown neon command. Use branch-create or branch-delete.", "unknown_command");
    }
    case "doctor": {
      const report = await createDoctorReport({ adapter: parsed.adapter, provider: parsed.provider, config: configError?.message });
      printReport(parsed, report, formatDoctorReport(report));
      if (!report.ready && !parsed.json) console.error(`Not ready for ${report.adapter}: ${report.blockers.join("; ")}.`);
      process.exitCode = report.ready ? 0 : 1;
      return;
    }
    case "verify": {
      const action = parsed.rest[0];
      if (action !== "providers") {
        throw usageError("Unknown verify command. Use providers.", "unknown_command");
      }
      const report = await createProviderVerificationReport({ provider: parsed.provider ?? parsed.adapter });
      printJson(report);
      process.exitCode = report.providers.every((entry) => entry.status === "passed" || entry.status === "ready") ? 0 : 1;
      return;
    }
    case "live-test": {
      const action = parsed.rest[0];
      if (action === "plan") {
        printJson(liveTestCommandPlan(parsed.provider ?? parsed.adapter));
        return;
      }
      if (action === "validate") {
        const report = createLiveEnvironmentValidationReport({ provider: parsed.provider ?? parsed.adapter });
        printJson(report);
        process.exitCode = report.providers.every((entry) => entry.status === "ready") ? 0 : 1;
        return;
      }
      throw usageError("Unknown live-test command. Use plan or validate.", "unknown_command");
    }
    case "capabilities": {
      const capsule = await createCapsule(parsed);
      const capabilities = capsule.capabilities();
      const report = createCapabilityReport(capsule.adapterName(), capabilities);
      printReport(parsed, report, formatCapabilityTable(report, { explain: parsed.explain }));
      return;
    }
    case "policy": {
      const action = parsed.rest[0];
      if (action !== "explain") {
        throw usageError("Unknown policy command. Use explain.", "unknown_command");
      }
      printJson(await createPolicyExplainReport(parsed));
      return;
    }
    case "receipt": {
      const action = parsed.rest[0];
      if (action === "verify") {
        const report = await createReceiptVerifyReport(parsed);
        printJson(report);
        process.exitCode = report.summary.valid ? 0 : 1;
        return;
      }
      if (action === "inspect") {
        printJson(await createReceiptInspectReport(parsed));
        return;
      }
      throw usageError("Unknown receipt command. Use verify or inspect.", "unknown_command");
    }
    case "audit": {
      if (parsed.rest[0] !== "export") throw usageError("Unknown audit command. Use export.", "unknown_command");
      await exportAudit(parsed);
      return;
    }
    case "preset": {
      const action = parsed.rest[0];
      if (action === "list") {
        printReport(parsed, presetCatalog, formatPresetCatalogTable(presetCatalog));
        return;
      }
      if (action === "explain") {
        const id = parsed.rest[1];
        if (!id) {
          throw usageError("Missing preset id. Use capsule preset explain <id>.", "missing_value");
        }
        const entry = presetCatalog.find((preset) => preset.id === id);
        if (!entry) {
          throw usageError(`Unknown preset "${id}". Run capsule preset list to see available presets.`);
        }
        printJson(entry);
        return;
      }
      throw usageError("Unknown preset command. Use list or explain.", "unknown_command");
    }
    case "preview": {
      const action = parsed.rest[0];
      if (action === "plan") {
        const report = await createPreviewPlanReport(parsed);
        printJson(report);
        process.exitCode = report.validation.ok ? 0 : 1;
        return;
      }
      if (action === "create") {
        printJson(await createPreviewCreateReport(parsed));
        process.exitCode = 0;
        return;
      }
      if (action === "destroy") {
        const report = await createPreviewDestroyReport(parsed, (count) =>
          confirm(modes, `Destroy ${count} recorded preview resources from ${parsed.cleanupFile}?`, parsed.yes, command)
        );
        printJson(report);
        // "unsupported" means only by-design-uncleanable resources (edge, job) were left behind;
        // that is not a failure. Only real failures ("partial") exit non-zero.
        process.exitCode = report.status === "partial" ? 1 : 0;
        return;
      }
      throw usageError("Unknown preview command. Use plan, create, or destroy.", "unknown_command");
    }
    case "classify": {
      const action = parsed.rest[0];
      if (action !== "provider") {
        throw usageError("Unknown classify command. Use provider.", "unknown_command");
      }
      const provider = parsed.rest[1] ?? parsed.provider;
      const service = parsed.rest[2] ?? parsed.name;
      if (!provider || !service) {
        throw usageError("Missing provider or service. Use capsule classify provider <provider> <service>.", "missing_value");
      }
      printJson(classifyProvider(provider, service));
      return;
    }
    case "adapter": {
      const action = parsed.rest[0];
      if (action !== "scaffold") {
        throw usageError("Unknown adapter command. Use namespaces or scaffold.", "unknown_command");
      }
      const provider = parsed.rest[1] ?? parsed.provider ?? parsed.name;
      if (!provider) {
        throw usageError("Missing provider. Use capsule adapter scaffold <provider> --domain <domain>.", "missing_value");
      }
      const plan = createAdapterScaffoldPlan({ provider, domains: parsed.domains ?? [], outDir: parsed.outDir });
      await writeAdapterScaffold(plan, { force: parsed.force });
      printJson({ provider: plan.provider, packageName: plan.packageName, packageDir: plan.packageDir, files: plan.files.map((file) => file.path) });
      return;
    }
    case "init": {
      const plan = createProjectInitPlan({ adapter: parsed.adapter, outDir: parsed.outDir });
      await writeProjectInitFiles(plan, { force: parsed.force });
      printJson({ adapter: plan.adapter, outDir: plan.outDir, files: plan.files.map((file) => file.path), installHint: plan.installHint, notes: plan.notes });
      return;
    }
    case "examples": {
      const action = parsed.rest[0];
      if (action === "list") {
        printJson(await createExamplesReport());
        return;
      }
      if (action === "run") {
        const id = parsed.rest[1] ?? parsed.name;
        if (!id) {
          throw usageError("Missing example id. Use capsule examples run <id>.", "missing_value");
        }
        const report = await runExampleCommand(id, { dryRun: parsed.dryRun });
        printJson(report);
        process.exitCode = report.status === "failed" ? (report.exitCode ?? 1) : 0;
        return;
      }
      throw usageError("Unknown examples command. Use list or run.", "unknown_command");
    }
    case "select": {
      const action = parsed.rest[0];
      if (action !== "provider") {
        throw usageError("Unknown select command. Use provider.", "unknown_command");
      }
      if (!parsed.recipe) {
        throw usageError("Missing --recipe.", "missing_value");
      }
      if (!isProviderSelectionRecipeId(parsed.recipe)) {
        throw usageError(`Unknown provider selection recipe "${parsed.recipe}". Recipes: ${completionRecipes.join(", ")}`);
      }
      const report = await selectProvidersForRecipe(parsed.recipe);
      printReport(parsed, report, formatProviderSelectionReport(report));
      return;
    }
    case "compare": {
      const action = parsed.rest[0];
      if (action !== "providers") {
        throw usageError("Unknown compare command. Use providers.", "unknown_command");
      }
      const left = parsed.leftAdapter ?? parsed.rest[1];
      const right = parsed.rightAdapter ?? parsed.rest[2];
      if (!left || !right) {
        throw usageError("Missing providers. Use capsule compare providers --left docker --right e2b.", "missing_value");
      }
      const report = await compareProviderCapabilities(left, right);
      printReport(parsed, report, formatProviderComparisonReport(report));
      return;
    }
    case "edge": {
      if (isEdgeLogs(parsed.name, parsed.positionals?.[0])) {
        if (!parsed.id?.trim()) throw usageError("Missing --id for edge logs.", "missing_value");
        if (!parsed.projectId?.trim()) throw usageError("Missing --project-id for edge logs.", "missing_value");
        const policy = await loadEffectivePolicy(parsed);
        evaluatePolicy(policy, { capabilityPath: "edge.logs", supportLevel: "native" });
        const capsule = await createCapsule(parsed, policy);
        const result = await capsule.edge.logs({
          id: parsed.id,
          providerOptions: { api: "runtime", projectId: parsed.projectId },
          limit: parsed.limit,
          ...(parsed.deadlineMs === undefined ? {} : { bounds: { deadlineMs: parsed.deadlineMs } })
        });
        printJson(result);
        return;
      }
      if (parsed.adapter !== "cloudflare" && parsed.adapter !== "vercel") {
        throw usageError("edge requires --adapter cloudflare or --adapter vercel.", "missing_value");
      }
      let spec: DeployEdgeSpec | undefined;
      if (parsed.configFile !== undefined) {
        const { edgeDeployConfigProfile } = await import("./edge-deploy-config.js");
        const profile = edgeDeployConfigProfile(parsed.adapter);
        spec = await readOperationConfig(parsed.configFile, profile.title, profile.parse);
      }
      const capsule = await createCapsule(parsed, await loadEffectivePolicy(parsed));
      if (!spec) {
        if (!parsed.name) throw usageError("Missing --name.", "missing_value");
        const sourcePath = parsed.rest[0];
        if (!sourcePath) throw usageError("Missing Worker module path.", "missing_value");
        spec = { name: parsed.name, source: { path: sourcePath, entrypoint: parsed.entrypoint }, routes: parsed.routes };
      }
      const deployment = await capsule.edge.deploy({ ...spec, runtime: "workers" });
      printJson(deployment);
      return;
    }
    case "job": {
      const action = parsed.positionals?.[0] ?? "run";
      if (action === "status" || action === "cancel") {
        const capsule = await createCapsule(parsed, await loadEffectivePolicy(parsed));
        const id = parsed.id ?? parsed.name ?? parsed.positionals?.[1];
        if (!id) {
          throw usageError("Missing --id.", "missing_value");
        }
        requireCapability(capsule, parsed.adapter, `job.${action}`);
        printJson(action === "status" ? await capsule.job.status({ id }) : await capsule.job.cancel({ id, reason: parsed.reason }));
        return;
      }
      let spec: RunJobSpec;
      if (parsed.configFile !== undefined && parsed.adapter === "lambda") {
        const { parseLambdaJobConfig } = await import("./lambda-job-config.js");
        spec = await readOperationConfig(parsed.configFile, "Lambda invocation config", parseLambdaJobConfig);
      } else if (parsed.configFile !== undefined) {
        const { parseKubernetesJobConfig } = await import("@capsule-sdk/kubernetes");
        spec = await readOperationConfig(parsed.configFile, "Kubernetes Job config", parseKubernetesJobConfig);
      } else {
        if (!parsed.image) throw usageError("Missing --image.", "missing_value");
        spec = { name: parsed.name, image: parsed.image, command: parsed.passthrough?.length ? parsed.passthrough : undefined };
      }
      // The same operation as `capsule run`: a lease and owner labels, so a killed run is found by gc.
      await withOwnedCapsule(parsed, async (capsule) => {
        requireCapability(capsule, parsed.adapter, "job.run");
        const run = await capsule.job.run(spec);
        printJson(run);
      });
      return;
    }
    case "service": {
      const action = parsed.rest[0] === "deploy" || parsed.rest[0] === "status" || parsed.rest[0] === "delete" ? parsed.rest[0] : "deploy";
      if (parsed.adapter !== "cloud-run" && parsed.adapter !== "kubernetes" && parsed.adapter !== "ecs" && parsed.adapter !== "azure-container-apps") {
        throw usageError("service requires --adapter cloud-run, kubernetes, ecs, or azure-container-apps.", "missing_value");
      }
      if (parsed.configFile !== undefined) {
        const profile = await requireServiceDeployProfile(parsed.adapter);
        const spec = await readOperationConfig(parsed.configFile, "Service deployment config", profile.parse);
        const capsule = await createCapsule(parsed, await loadEffectivePolicy(parsed));
        requireCapability(capsule, parsed.adapter, "service.deploy");
        printJson(await capsule.service.deploy(spec));
        return;
      }
      if (parsed.secretEnv && (action !== "deploy" || parsed.adapter !== "cloud-run")) {
        throw usageError("--secret-env requires service deploy --adapter cloud-run.", "invalid_arguments");
      }
      const providerOptions = cloudRunSecretEnvironment(parsed.secretEnv);
      const capsule = await createCapsule(parsed, await loadEffectivePolicy(parsed));
      if (action === "status") {
        const id = parsed.id ?? parsed.name ?? parsed.rest[1];
        if (!id) {
          throw usageError("Missing --id.", "missing_value");
        }
        requireCapability(capsule, parsed.adapter, "service.status");
        printJson(await capsule.service.status({ id }));
        return;
      }
      if (action === "delete") {
        const id = parsed.id ?? parsed.name ?? parsed.rest[1];
        if (!id) {
          throw usageError("Missing --id.", "missing_value");
        }
        requireCapability(capsule, parsed.adapter, "service.delete");
        await confirm(modes, `Delete service ${id} on ${capsule.adapterName()}?`, parsed.yes, command);
        printJson(await capsule.service.delete({ id, force: parsed.force, reason: parsed.reason }));
        return;
      }
      if (!parsed.name) {
        throw usageError("Missing --name.", "missing_value");
      }
      if (!parsed.image) {
        throw usageError("Missing --image.", "missing_value");
      }
      requireCapability(capsule, parsed.adapter, "service.deploy");
      const deployment = await capsule.service.deploy({
        name: parsed.name,
        image: parsed.image,
        ports: parsed.port ? [{ port: parsed.port, protocol: "http" }] : undefined,
        providerOptions
      });
      printJson(deployment);
      return;
    }
    case "machine": {
      if (parsed.adapter !== "ec2" && parsed.adapter !== "fly") {
        throw usageError("machine requires --adapter ec2 or --adapter fly.", "missing_value");
      }
      if (parsed.configFile !== undefined) {
        const { machineCreateConfigProfile } = await import("./machine-create-config.js");
        const { schema, parse } = machineCreateConfigProfile(parsed.adapter);
        const spec = await readOperationConfig(parsed.configFile, schema.title, parse);
        const capsule = await createCapsule(parsed, await loadEffectivePolicy(parsed));
        printJson(await capsule.machine.create({ ...spec, region: parsed.region }));
        return;
      }
      const capsule = await createCapsule(parsed, await loadEffectivePolicy(parsed));
      if (!parsed.name) {
        throw usageError("Missing --name.", "missing_value");
      }
      const machine = await capsule.machine.create({
        name: parsed.name,
        image: parsed.imageId ?? parsed.image,
        size: parsed.instanceType,
        region: parsed.region
      });
      printJson(machine);
      return;
    }
    case "run": {
      // A run that returns, in any state, has nothing left: the container is removed when it exits.
      await withOwnedCapsule(parsed, async (capsule) => {
        const image = parsed.image ?? "node:22";
        const program = parsed.passthrough?.length ? parsed.passthrough : ["node", "-e", "console.log('hello from capsule')"];
        const run = await capsule.job.run({ image, command: program });
        process.exitCode = writeRun(modes, parsed, { adapter: capsule.adapterName(), image, command: program, status: run.status }, run.result, run.receipt);
      });
      return;
    }
    case "sandbox": {
      const config =
        parsed.configFile === undefined
          ? {
              image: parsed.image ?? "node:22",
              command: parsed.passthrough?.length ? parsed.passthrough : ["node", "-e", "console.log('hello from sandbox')"]
            }
          : await readOperationConfig<DockerSandboxConfig | E2BSandboxConfig>(
              parsed.configFile,
              "Sandbox config",
              (await sandboxConfigProfile(parsed.adapter)).parse
            );
      const spec = "template" in config ? { image: config.template, timeoutMs: config.timeoutMs } : { image: config.image };
      const { command: program } = config;
      await withOwnedCapsule(parsed, async (capsule) => {
        const sandbox = await capsule.sandbox.create(spec);
        try {
          const result = await sandbox.exec({ command: program });
          process.exitCode = writeRun(
            modes,
            parsed,
            { adapter: capsule.adapterName(), image: spec.image, command: program, status: "succeeded" },
            result,
            result.receipt
          );
        } finally {
          await sandbox.destroy();
        }
      });
      return;
    }
    case "gc": {
      await runGc(parsed, modes, command);
      return;
    }
  }
}

// stdout carries the program's stdout and nothing else; stderr carries its stderr, then one receipt line.
// With --json, stdout is one document holding both streams and the receipt. Returns the exit code.
function writeRun(
  modes: Modes,
  parsed: ParsedArgs,
  job: { adapter: string; image: string; command: string[]; status: string },
  result: { exitCode: number; stdout: string; stderr: string; truncation?: unknown } | undefined,
  receipt: CapsuleReceipt | undefined
): number {
  const exitCode = result?.exitCode ?? exitCodes.failure;
  if (modes.json) {
    printJson({
      job: {
        ...job,
        exitCode: result?.exitCode ?? null,
        stdout: result?.stdout ?? "",
        stderr: result?.stderr ?? "",
        ...(result?.truncation ? { truncation: result.truncation } : {})
      },
      receipt: receipt ?? null,
      outcome: result ? "ran" : "unknown"
    });
    return exitCode;
  }
  if (result) {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
  }
  // Without a receipt file the receipt lived only in memory; say so rather than print an id nothing can look up.
  const where = parsed.receiptFile ? ` in ${parsed.receiptFile}` : " (not saved; add --receipt-file to keep it)";
  const outcome = result ? `exit ${result.exitCode}` : `no result (status ${job.status})`;
  console.error(`capsule: ran on ${job.adapter}, ${outcome}${receipt ? `, receipt ${receipt.id}${where}` : ""}`);
  return exitCode;
}

// The output modes come from the same parse main uses, so an error and a success on one command line
// agree. Only a line that does not parse falls back to scanning the tokens before --.
function modeFlags(argv: string[]): ModeFlags {
  try {
    return parse(argv);
  } catch {
    const handoff = argv.indexOf("--");
    const own = handoff === -1 ? argv : argv.slice(0, handoff);
    return {
      json: own.includes("--json"),
      nonInteractive: own.includes("--non-interactive"),
      noColor: own.includes("--no-color"),
      debug: own.includes("--debug")
    };
  }
}

// Entry point: runs main, renders any failure once on stderr, and returns the exit code.
export async function runCli(argv: string[]): Promise<number> {
  const modes = resolveModes(modeFlags(argv));
  process.exitCode = undefined;
  try {
    await main(argv);
    return Number(process.exitCode ?? exitCodes.ok);
  } catch (error) {
    const failure = toCliError(error);
    renderError(failure, modes, (text) => console.error(text));
    return failure.exitCode;
  }
}

// True when this file is the program node was started with. npm installs the bin as a symlink and /tmp is
// a symlink on macOS, so process.argv[1] can name a link while import.meta.url names the real file;
// comparing the strings made the CLI exit 0 without running any command. Both sides are resolved.
function invokedAsProgram(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedAsProgram()) {
  // A closed stdout (`capsule ... | head`) ends the run quietly.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") process.exit(exitCodes.ok);
    throw error;
  });
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
