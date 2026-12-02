import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign as signWithKey } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReceipt, explainPolicy, type ServiceStatusResult } from "@capsule-sdk/core";
import { describe, expect, test, vi } from "vitest";
import { emulationCatalog, emulationModes } from "./emulate-catalog.js";
import {
  applyCapsuleConfig,
  classifyProvider,
  coercePolicySpecNow,
  compareProviderCapabilities,
  capabilityExplanations,
  createAdapterScaffoldPlan,
  createDoctorReport,
  createExamplesReport,
  createLiveEnvironmentValidationReport,
  createProviderVerificationReport,
  createProjectInitPlan,
  createShellCompletionScript,
  liveTestCommandPlan,
  main,
  runCli,
  parse,
  redactPolicyExplanation,
  selectProvidersForRecipe,
  runExampleCommand,
  writeAdapterScaffold,
  writeProjectInitFiles,
  providerCredentialDiagnostics
} from "./index.js";

describe("CLI doctor credential diagnostics", () => {
  test("reports only the supported Cloud Run credential environment variables", () => {
    const unsupported = providerCredentialDiagnostics({ GOOGLE_APPLICATION_CREDENTIALS_JSON: "synthetic-json" }, "cloud-run");
    expect(unsupported).toMatchObject([
      {
        status: "missing",
        configuredEnv: [],
        requiredEnv: ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_OAUTH_ACCESS_TOKEN"],
        missingEnv: ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_OAUTH_ACCESS_TOKEN"],
        notes: [expect.stringContaining("gcloud auth application-default login")]
      }
    ]);
    for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_OAUTH_ACCESS_TOKEN"]) {
      expect(providerCredentialDiagnostics({ [name]: "synthetic-credential" }, "cloud-run")).toMatchObject([
        { status: "configured", configuredEnv: [name], missingEnv: [] }
      ]);
    }
  });

  test("reports configured and missing providers without secret values", () => {
    const diagnostics = providerCredentialDiagnostics({
      E2B_API_KEY: "secret-e2b",
      AZURE_ACCESS_TOKEN: "secret-azure",
      AZURE_SUBSCRIPTION_ID: "sub-1",
      AZURE_RESOURCE_GROUP: "rg-1"
    });

    expect(diagnostics.find((item) => item.provider === "e2b")).toMatchObject({
      provider: "e2b",
      status: "configured",
      configuredEnv: ["E2B_API_KEY"],
      missingEnv: []
    });
    expect(diagnostics.find((item) => item.provider === "azure-container-apps")).toMatchObject({
      provider: "azure-container-apps",
      status: "missing",
      configuredEnv: ["AZURE_ACCESS_TOKEN", "AZURE_SUBSCRIPTION_ID", "AZURE_RESOURCE_GROUP"],
      missingEnv: ["AZURE_LOCATION", "AZURE_CONTAINERAPPS_ENVIRONMENT_ID"]
    });
    expect(JSON.stringify(diagnostics)).not.toContain("secret-e2b");
    expect(JSON.stringify(diagnostics)).not.toContain("secret-azure");
  });

  test("filters AWS-backed adapters to the shared AWS credential diagnostic", () => {
    expect(providerCredentialDiagnostics({ AWS_PROFILE: "dev" }, "ecs")).toEqual([
      expect.objectContaining({
        provider: "aws",
        status: "configured",
        configuredEnv: ["AWS_PROFILE"]
      })
    ]);
  });

  test("recognizes project-scoped env aliases without exposing values", () => {
    const diagnostics = providerCredentialDiagnostics(
      {
        CAPSULE_WORKER_API_TOKEN: "secret-cloudflare-token",
        CAPSULE_WORKER_ACCOUNT_ID: "secret-cloudflare-account",
        CAPSULE_POSTGRES_PROJECT_ID: "secret-neon-project"
      },
      "cloudflare"
    );

    expect(diagnostics).toEqual([
      expect.objectContaining({
        provider: "cloudflare",
        status: "configured",
        configuredEnv: ["CAPSULE_WORKER_API_TOKEN", "CAPSULE_WORKER_ACCOUNT_ID"],
        missingEnv: [],
        requiredEnv: [
          "CLOUDFLARE_API_TOKEN",
          "CAPSULE_WORKER_API_TOKEN",
          "CLOUDFLARE_WORKERS_FREE_API_TOKEN",
          "CLOUDFLARE_ACCOUNT_ID",
          "CAPSULE_WORKER_ACCOUNT_ID",
          "CLOUDFLARE_WORKERS_FREE_ACCOUNT_ID"
        ]
      })
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain("secret-cloudflare-token");
    expect(JSON.stringify(diagnostics)).not.toContain("secret-cloudflare-account");
  });

  test("creates the doctor output shape", async () => {
    await expect(createDoctorReport({ env: { NEON_API_KEY: "secret-neon" }, adapter: "neon", dockerCheck: async () => false })).resolves.toMatchObject({
      docker: "unavailable",
      providers: [
        expect.objectContaining({
          provider: "neon",
          status: "configured",
          configuredEnv: ["NEON_API_KEY"]
        })
      ]
    });
  });

  test("checks the user's machine, not Capsule's repository, and is ready for docker in an empty directory", async () => {
    const empty = await mkdtemp(join(tmpdir(), "capsule-doctor-"));
    try {
      const report = await createDoctorReport({ env: {}, cwd: empty, dockerCheck: async () => true });
      expect(report).toMatchObject({ adapter: "docker", ready: true, blockers: [], docker: "available", config: { status: "absent" } });
      expect(report.node).toMatchObject({ version: process.version, requirement: ">=22", supported: true });
      expect(JSON.stringify(report)).not.toMatch(/release:audit|pnpm-workspace|packages\//);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  test("names what blocks the selected adapter: Docker for docker, required credentials for cloud adapters", async () => {
    const noDocker = await createDoctorReport({ env: {}, dockerCheck: async () => false });
    expect(noDocker.ready).toBe(false);
    expect(noDocker.blockers.join()).toMatch(/Docker is not reachable/);
    const e2b = await createDoctorReport({ env: {}, adapter: "e2b", dockerCheck: async () => false });
    expect(e2b).toMatchObject({ adapter: "e2b", ready: false, blockers: ["set E2B_API_KEY"] });
    const configured = await createDoctorReport({ env: { E2B_API_KEY: "secret-value" }, adapter: "e2b", dockerCheck: async () => false });
    expect(configured.ready).toBe(true);
    expect(JSON.stringify(configured)).not.toContain("secret-value");
  });

  test("prints doctor as a human table by default and stable json on request", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await main(["doctor", "--adapter", "neon"]);
      const tableOutput = String(log.mock.calls[0]?.[0]);
      expect(tableOutput).toContain("Capsule doctor");
      expect(tableOutput).toContain("Providers");
      expect(tableOutput).toContain("neon");
      expect(() => JSON.parse(tableOutput)).toThrow();

      log.mockClear();
      await main(["doctor", "--adapter", "neon", "--json"]);
      const jsonOutput = JSON.parse(String(log.mock.calls[0]?.[0])) as Awaited<ReturnType<typeof createDoctorReport>>;
      expect(jsonOutput.node.version).toBe(process.version);
      expect(jsonOutput.adapter).toBe("neon");
      expect(jsonOutput.providers[0]?.provider).toBe("neon");
    } finally {
      log.mockRestore();
      error.mockRestore();
      process.exitCode = undefined;
    }
  });
});

describe("CLI capability explanations", () => {
  test("classifies provider services by Capsule domain", async () => {
    expect(parse(["classify", "provider", "cloudflare", "workers"])).toMatchObject({
      command: "classify",
      rest: ["provider", "cloudflare", "workers"]
    });
    expect(classifyProvider("fly", "mpg")).toMatchObject({
      classification: {
        domains: ["database", "resource"],
        notCapabilities: expect.arrayContaining(["machine.create"])
      }
    });

    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await main(["classify", "provider", "neon", "postgres"]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as ReturnType<typeof classifyProvider>;
      expect(output.classification?.domains).toEqual(["database", "resource"]);
    } finally {
      log.mockRestore();
    }
  });

  test("creates an adapter scaffold plan without claiming provider support", async () => {
    const plan = createAdapterScaffoldPlan({ provider: "acme-cloud", domains: ["sandbox", "job"], outDir: "tmp-packages" });

    expect(plan).toMatchObject({
      provider: "acme-cloud",
      packageName: "@capsule-sdk/acme-cloud",
      factoryName: "acmeCloud",
      packageDir: join("tmp-packages", "adapter-acme-cloud"),
      domains: ["sandbox", "job"]
    });
    expect(plan.files.map((file) => file.path)).toEqual([
      join("tmp-packages", "adapter-acme-cloud", "package.json"),
      join("tmp-packages", "adapter-acme-cloud", "tsconfig.json"),
      join("tmp-packages", "adapter-acme-cloud", "src/index.ts"),
      join("tmp-packages", "adapter-acme-cloud", "src/acme-cloud-adapter.ts"),
      join("tmp-packages", "adapter-acme-cloud", "src/acme-cloud.test.ts")
    ]);
    expect(plan.files.find((file) => file.path.endsWith("acme-cloud-adapter.ts"))?.content).toContain('create: "unsupported"');
    expect(plan.files.find((file) => file.path.endsWith("acme-cloud-adapter.ts"))?.content).toContain('run: "unsupported"');
  });

  test("writes adapter scaffold files and refuses overwrites without force", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-scaffold-"));
    try {
      const plan = createAdapterScaffoldPlan({ provider: "sample", domains: ["edge"], outDir: root });
      await writeAdapterScaffold(plan);

      await expect(readFile(join(root, "adapter-sample", "src/sample-adapter.ts"), "utf8")).resolves.toContain('deploy: "unsupported"');
      await expect(writeAdapterScaffold(plan)).rejects.toThrow("Refusing to overwrite");
      await expect(writeAdapterScaffold(plan, { force: true })).resolves.toBe(plan);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("parses provider selection recipes", () => {
    expect(parse(["select", "provider", "--recipe", "sandbox"])).toMatchObject({
      command: "select",
      recipe: "sandbox",
      rest: ["provider"]
    });
  });

  test("ranks comparable providers for a built-in recipe", async () => {
    const report = await selectProvidersForRecipe("service-api");

    expect(report.recipe.id).toBe("service-api");
    expect(report.results[0]).toMatchObject({
      provider: expect.stringMatching(/cloud-run|kubernetes|azure-container-apps/),
      requiredSatisfied: expect.any(Number),
      requiredTotal: expect.any(Number)
    });
    expect(report.results.find((entry) => entry.provider === "e2b")?.missingRequired.map((entry) => entry.path)).toContain("service.deploy");
  });

  test("prints provider selection from the select provider command", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await main(["select", "provider", "--recipe", "sandbox", "--json"]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as Awaited<ReturnType<typeof selectProvidersForRecipe>>;

      expect(output.recipe.id).toBe("sandbox");
      expect(output.results[0]?.provider).toBe("docker");
      expect(output.results[0]?.missingRequired).toEqual([]);

      log.mockClear();
      await main(["select", "provider", "--recipe", "sandbox"]);
      const tableOutput = String(log.mock.calls[0]?.[0]);
      expect(tableOutput).toContain("Provider selection: sandbox");
      expect(tableOutput).toContain("Provider");
      expect(tableOutput).toContain("Score");
      expect(tableOutput).toContain("docker");
      expect(() => JSON.parse(tableOutput)).toThrow();
    } finally {
      log.mockRestore();
    }
  });

  test("parses provider comparison adapters", () => {
    expect(parse(["compare", "providers", "--left", "docker", "--right", "e2b"])).toMatchObject({
      command: "compare",
      leftAdapter: "docker",
      rightAdapter: "e2b",
      rest: ["providers"]
    });
  });

  test("compares provider capabilities with diff and compatibility scores", async () => {
    const report = await compareProviderCapabilities("docker", "e2b");

    expect(report.left.provider).toBe("docker");
    expect(report.right.provider).toBe("e2b");
    expect(report.diff).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "sandbox.exposePort",
          left: "native",
          right: "experimental"
        })
      ])
    );
    expect(report.left.compatibility.score).toBeGreaterThanOrEqual(0);
    expect(report.left.compatibility.score).toBeGreaterThan(report.right.compatibility.score);
  });

  test("prints provider comparison from the compare providers command", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let output: { left: { provider: string }; right: { provider: string }; diff: Array<{ path: string }> };
    try {
      await main(["compare", "providers", "--left", "docker", "--right", "e2b", "--json"]);
      output = JSON.parse(String(log.mock.calls[0]?.[0])) as typeof output;

      log.mockClear();
      await main(["compare", "providers", "--left", "docker", "--right", "e2b"]);
      const tableOutput = String(log.mock.calls[0]?.[0]);
      expect(tableOutput).toContain("Provider comparison: docker vs e2b");
      expect(tableOutput).toContain("Provider");
      expect(tableOutput).toContain("Score");
      expect(tableOutput).toContain("sandbox.exposePort");
      expect(() => JSON.parse(tableOutput)).toThrow();
    } finally {
      log.mockRestore();
    }

    expect(output).toMatchObject({
      left: { provider: "docker" },
      right: { provider: "e2b" }
    });
    expect(output.diff).toEqual(expect.arrayContaining([expect.objectContaining({ path: "sandbox.exposePort" })]));
  });

  test("rejects unknown provider comparison names", async () => {
    await expect(compareProviderCapabilities("dockre", "e2b")).rejects.toThrow('Unknown provider "dockre"');
  });

  test("compares ECS capabilities without requiring deployment options", async () => {
    await expect(compareProviderCapabilities("ecs", "e2b")).resolves.toMatchObject({ left: { provider: "ecs" } });
  });

  test("compares qualified cloud adapters using their existing service identities", async () => {
    const legacy = await compareProviderCapabilities("ecs", "cloud-run");
    expect(await compareProviderCapabilities("aws.ecs", "gcp.cloud-run")).toEqual(legacy);
  });

  test("queries the same ECS service and applies the same policy through both adapter spellings", async () => {
    const serviceArn = "arn:aws:ecs:eu-west-1:000000000000:service/demo/api";
    const calls: { target: string | string[] | undefined; input: unknown }[] = [];
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      calls.push({ target: request.headers["x-amz-target"], input: JSON.parse(body) });
      response.setHeader("content-type", "application/x-amz-json-1.1");
      response.end(JSON.stringify({ services: [{ serviceArn, serviceName: "api", status: "ACTIVE", desiredCount: 1, runningCount: 1 }] }));
    });
    const dir = await mkdtemp(join(tmpdir(), "capsule-ecs-namespace-"));
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("ECS loopback server has no TCP listener");
      vi.stubEnv("AWS_ENDPOINT_URL_ECS", `http://127.0.0.1:${address.port}`);
      vi.stubEnv("AWS_IGNORE_CONFIGURED_ENDPOINT_URLS", "false");
      vi.stubEnv("AWS_PROFILE", undefined);
      vi.stubEnv("AWS_ACCESS_KEY_ID", "loopback-key");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "loopback-secret");
      vi.stubEnv("AWS_SESSION_TOKEN", undefined);
      const policyFile = join(dir, "capsule.policy.json");
      const policy = { approvals: { required: true, reason: "protect deployments" } };
      await writeFile(policyFile, JSON.stringify(policy));
      const flags = [
        "--region",
        "eu-west-1",
        "--cluster",
        "demo",
        "--task-definition",
        "api:1",
        "--container-name",
        "main",
        "--id",
        "api",
        "--policy-file",
        policyFile,
        "--json"
      ];
      const results = [];
      for (const adapter of ["ecs", "aws.ecs"]) {
        await main(["service", "status", "--adapter", adapter, ...flags]);
        const { receipt, ...status } = JSON.parse(String(output.mock.lastCall?.[0])) as ServiceStatusResult;
        expect(receipt).toMatchObject({ provider: "ecs", adapter: "ecs", type: "service.status", policy: { decision: "allowed", applied: policy } });
        results.push(status);
      }
      expect(results[0]).toMatchObject({ id: serviceArn, name: "api", provider: "ecs", status: "ready" });
      expect(results[1]).toEqual(results[0]);
      const expectedCall = { target: "AmazonEC2ContainerServiceV20141113.DescribeServices", input: { cluster: "demo", services: ["api"] } };
      expect(calls).toEqual([expectedCall, expectedCall]);
    } finally {
      output.mockRestore();
      vi.unstubAllEnvs();
      if (server.listening) {
        const closed = once(server, "close");
        server.close();
        await closed;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each(["bash", "zsh", "fish"] as const)("%s completes executable qualified adapters", (shell) => {
    const script = createShellCompletionScript(shell);
    expect(script).toContain("aws.ec2");
    expect(script).toContain("aws.ecs");
    expect(script).toContain("aws.lambda");
    expect(script).toContain("gcp.cloud-run");
    expect(script).not.toContain("gcp.gce");
  });

  test("prints remediation hints for unsupported CLI capabilities", async () => {
    await expect(main(["job", "run", "--adapter", "neon", "--image", "node:22"])).rejects.toThrow(
      "neon does not support job.run. Choose another adapter, change the workflow requirements, or use a provider-specific escape hatch for job.run. Docs: https://github.com/EfeDurmaz16/capsule/blob/main/docs/capability-model.md. Safe retry: inspect adapter capabilities or choose a supported adapter before retrying; Capsule failed before provider execution."
    );
    await expect(main(["job", "run", "--adapter", "neon", "--image", "node:22"])).rejects.toMatchObject({
      reason: "unsupported_capability",
      next: ["capsule", "capabilities", "--adapter", "neon", "--explain"]
    });
  });

  test("parses the explain flag", () => {
    expect(parse(["capabilities", "--adapter", "neon", "--explain"])).toMatchObject({
      command: "capabilities",
      adapter: "neon",
      explain: true
    });
  });

  test("parses the capabilities json flag", () => {
    expect(parse(["capabilities", "--adapter", "docker", "--json"])).toMatchObject({
      command: "capabilities",
      adapter: "docker",
      json: true
    });
  });

  test("prints capabilities as a table by default", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let output = "";
    try {
      await main(["capabilities", "--adapter", "docker"]);
      output = String(log.mock.calls[0]?.[0]);
    } finally {
      log.mockRestore();
    }

    expect(output).toContain("Adapter: docker");
    expect(output).toContain("Capability");
    expect(output).toContain("Level");
    expect(output).toContain("Supported");
    expect(output).toContain("sandbox.networkPolicy");
    expect(output).toContain("experimental");
    expect(output).toContain("service.deploy");
    expect(output).toContain("unsupported");
    expect(() => JSON.parse(output)).toThrow();
  });

  test("prints capabilities as stable json for automation", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let output: {
      adapter: string;
      entries: Array<{ path: string; level: string; supported: boolean; guidance: string }>;
    };
    try {
      await main(["capabilities", "--adapter", "docker", "--json"]);
      output = JSON.parse(String(log.mock.calls[0]?.[0])) as typeof output;
    } finally {
      log.mockRestore();
    }

    expect(output.adapter).toBe("docker");
    expect(output.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "sandbox.networkPolicy", level: "experimental", supported: true }),
        expect.objectContaining({ path: "service.deploy", level: "unsupported", supported: false })
      ])
    );
  });

  test("prints capability guidance in explain table mode", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let output = "";
    try {
      await main(["capabilities", "--adapter", "docker", "--explain"]);
      output = String(log.mock.calls[0]?.[0]);
    } finally {
      log.mockRestore();
    }

    expect(output).toContain("Guidance");
    expect(output).toContain("sandbox.networkPolicy should be gated behind explicit opt-in");
  });

  test("formats capabilities as support-level explanations", () => {
    expect(
      capabilityExplanations({
        sandbox: {
          create: "native",
          exec: "native",
          fileRead: "native",
          fileWrite: "native",
          fileList: "native",
          destroy: "native",
          snapshot: "experimental"
        }
      })
    ).toContainEqual({
      path: "sandbox.snapshot",
      level: "experimental",
      supported: true,
      summary: "The adapter/provider exposes this capability, but behavior may still change or be incomplete.",
      guidance: "sandbox.snapshot should be gated behind explicit opt-in, tests, or provider-specific checks."
    });
  });
});

describe("CLI project init", () => {
  test("creates an init plan with config, policy, and install hint but no secrets", () => {
    expect(parse(["init", "--adapter", "e2b", "--out-dir", "sample"])).toMatchObject({
      command: "init",
      adapter: "e2b",
      outDir: "sample"
    });

    const plan = createProjectInitPlan({ adapter: "e2b", outDir: "sample" });

    expect(plan).toMatchObject({
      adapter: "e2b",
      outDir: "sample",
      installHint: "pnpm add @capsule-sdk/core @capsule-sdk/e2b"
    });
    expect(plan.files.map((file) => file.path)).toEqual([join("sample", "capsule.config.json"), join("sample", "capsule.policy.json")]);
    expect(JSON.stringify(plan)).not.toMatch(/API_KEY|TOKEN=|SECRET=|sk_/);
  });

  test("writes init files and refuses overwrites without force", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-init-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await main(["init", "--adapter", "mock-neon", "--out-dir", root]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        adapter: string;
        files: string[];
        installHint: string;
        notes: string[];
      };
      const configText = await readFile(join(root, "capsule.config.json"), "utf8");
      const policyText = await readFile(join(root, "capsule.policy.json"), "utf8");
      const config = JSON.parse(configText) as { adapter: string; policyFile: string; receipts: { enabled: boolean; path: string } };
      const policy = JSON.parse(policyText) as { network: { mode: string }; secrets: { allowed: string[] }; limits: { timeoutMs: number } };

      expect(output).toMatchObject({
        adapter: "mock-neon",
        files: [join(root, "capsule.config.json"), join(root, "capsule.policy.json")],
        installHint: "pnpm add @capsule-sdk/core @capsule-sdk/mock"
      });
      expect(output.notes).toContain("No secrets were written; configure provider credentials through environment variables or provider-native auth.");
      expect(output.notes.some((note) => note.includes("secrets.allowed to []") && note.includes("denies every environment key by default"))).toBe(true);
      expect(config).toMatchObject({
        adapter: "mock-neon",
        policyFile: "capsule.policy.json",
        receipts: { enabled: true, path: ".capsule/receipts.jsonl" }
      });
      expect(policy).toMatchObject({
        network: { mode: "none" },
        secrets: { allowed: [] },
        limits: { timeoutMs: 60_000 }
      });
      expect(`${configText}\n${policyText}`).not.toMatch(/API_KEY|TOKEN=|SECRET=|sk_/);

      await expect(writeProjectInitFiles(createProjectInitPlan({ outDir: root }))).rejects.toThrow("Refusing to overwrite");
      await expect(writeProjectInitFiles(createProjectInitPlan({ outDir: root }), { force: true })).resolves.toMatchObject({ outDir: root });
    } finally {
      log.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("CLI runnable examples", () => {
  test("lists credential-free examples and marks Docker examples as gated", async () => {
    expect(parse(["examples", "run", "capability-check", "--dry-run"])).toMatchObject({
      command: "examples",
      rest: ["run", "capability-check"],
      dryRun: true
    });

    const report = await createExamplesReport({ workspaceRoot: process.cwd() });

    expect(report.examples.find((example) => example.id === "capability-check")).toMatchObject({
      packageName: "@capsule-sdk/example-capability-check",
      runnableWithoutCredentials: true,
      command: ["pnpm", "--filter", "@capsule-sdk/example-capability-check", "start"]
    });
    expect(report.examples.find((example) => example.id === "sandbox-docker")).toMatchObject({
      runnableWithoutCredentials: false,
      credentialMode: "local-docker"
    });
  });

  test("prints example list and dry-run run commands", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await main(["examples", "list"]);
      const listOutput = JSON.parse(String(log.mock.calls[0]?.[0])) as Awaited<ReturnType<typeof createExamplesReport>>;
      expect(listOutput.examples.map((example) => example.id)).toContain("policy-receipts");

      log.mockClear();
      await main(["examples", "run", "policy-receipts", "--dry-run"]);
      const runOutput = JSON.parse(String(log.mock.calls[0]?.[0])) as { status: string; command: string[]; example: { id: string } };
      expect(runOutput).toMatchObject({
        status: "planned",
        command: ["pnpm", "--filter", "@capsule-sdk/example-policy-receipts", "start"],
        example: { id: "policy-receipts" }
      });
    } finally {
      log.mockRestore();
    }
  });

  test("runs credential-free examples with live-provider opt-in disabled", async () => {
    const calls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const result = await runExampleCommand("agent-code-execution", {
      workspaceRoot: process.cwd(),
      runner: (command, args, options) => {
        calls.push({ command, args, env: options.env });
        return { status: 0, stdout: "mock example ok\n", stderr: "" };
      }
    });

    expect(result).toMatchObject({
      status: "passed",
      exitCode: 0,
      stdout: "mock example ok\n"
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: "pnpm",
      args: ["--filter", "@capsule-sdk/example-agent-code-execution", "start"]
    });
    expect(calls[0]?.env.CAPSULE_LIVE_TESTS).toBeUndefined();

    await expect(runExampleCommand("sandbox-docker", { workspaceRoot: process.cwd() })).rejects.toThrow("requires local Docker");
  });
});

describe("CLI shell completions", () => {
  test("generates bash, zsh, and fish completion scripts without extra dependencies", async () => {
    expect(parse(["completion", "bash"])).toMatchObject({
      command: "completion",
      rest: ["bash"]
    });

    expect(createShellCompletionScript("bash")).toContain("complete -F _capsule_completions capsule");
    expect(createShellCompletionScript("bash")).toContain(
      "run sandbox gc capabilities emulate doctor policy receipt audit job service machine edge neon preview preset select compare classify init examples adapter live-test verify completion help"
    );
    expect(createShellCompletionScript("zsh")).toContain("#compdef capsule");
    expect(createShellCompletionScript("zsh")).toContain("shells=(bash zsh fish)");
    expect(createShellCompletionScript("fish")).toContain("complete -c capsule -f");
    expect(createShellCompletionScript("fish")).toContain('complete -c capsule -n "__fish_use_subcommand" -a "completion"');

    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await main(["completion", "fish"]);
      expect(String(log.mock.calls[0]?.[0])).toContain("complete -c capsule");
    } finally {
      log.mockRestore();
    }
  });

  test("uses the emulation catalog for shell completion values", () => {
    const providers = emulationCatalog()
      .providers.map(({ provider }) => provider)
      .join(" ");
    const modes = Object.keys(emulationModes).join(" ");
    const fish = createShellCompletionScript("fish");
    expect(fish).toContain(`__fish_seen_subcommand_from emulate" -l provider -xa "${providers}"`);
    expect(fish).toContain(`__fish_seen_subcommand_from run" -l mode -xa "${modes}"`);
    const zsh = createShellCompletionScript("zsh");
    expect(zsh).toContain(`providers=(${providers})`);
    expect(zsh).toContain(`modes=(${modes})`);
  });

  test.skipIf(process.platform === "win32")("completes the real bash command line in emulation context", () => {
    const script = createShellCompletionScript("bash");
    const complete = (...words: string[]) => {
      const result = spawnSync(
        "bash",
        ["-c", script + '\nCOMP_WORDS=("capsule" "$@"); COMP_CWORD=$#; _capsule_completions; printf "%s\\n" "${COMPREPLY[@]}"', "--", ...words],
        { encoding: "utf8" }
      );
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim().split("\n");
    };
    expect(complete("--json", "emulate", "run", "--provider", "")).toEqual(emulationCatalog().providers.map(({ provider }) => provider));
    expect(complete("emulate", "run", "--mode", "")).toEqual(Object.keys(emulationModes));
    expect(complete("doctor", "--provider", "mock-")).toContain("mock-neon");
  });

  test("rejects unsupported completion shells", async () => {
    await expect(main(["completion", "powershell"])).rejects.toThrow('Unsupported shell "powershell". Supported shells: bash, zsh, fish.');
  });
});

describe("CLI policy explain", () => {
  test("parses policy explain file inputs", () => {
    expect(parse(["policy", "explain", "--capability", "job.run", "--policy-file", "policy.json", "--spec-file", "spec.json"])).toMatchObject({
      command: "policy",
      rest: ["explain"],
      capability: "job.run",
      policyFile: "policy.json",
      specFile: "spec.json"
    });
  });

  test("prints denied policy explanation without executing a provider action", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-policy-explain-"));
    const policyFile = join(root, "policy.json");
    const specFile = join(root, "spec.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await writeFile(policyFile, JSON.stringify({ approvals: { required: true, reason: "production cleanup" } }), "utf8");
      await writeFile(specFile, JSON.stringify({ env: { TOKEN: "secret-token" }, resource: { type: "job", name: "nightly" } }), "utf8");

      await main(["policy", "explain", "--adapter", "docker", "--capability", "job.run", "--policy-file", policyFile, "--spec-file", specFile]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        adapter: string;
        capabilityPath: string;
        supportLevel: string;
        policy: { decision: string; reason?: string; violations: string[]; input: { envKeys?: string[] } };
      };

      expect(output).toMatchObject({
        adapter: "docker",
        capabilityPath: "job.run",
        supportLevel: "native",
        policy: {
          decision: "denied",
          reason: "Approval required by policy: production cleanup",
          input: { envKeys: ["TOKEN"] },
          violations: ["production cleanup"]
        }
      });
      expect(JSON.stringify(output)).not.toContain("secret-token");
    } finally {
      log.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("explains policy for unsupported adapter capabilities without executing them", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await main(["policy", "explain", "--adapter", "neon", "--capability", "job.run"]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        supportLevel: string;
        policy: { decision: string; notes: string[] };
      };

      expect(output.supportLevel).toBe("unsupported");
      expect(output.policy).toMatchObject({
        decision: "allowed",
        notes: ["Adapter support level for job.run: unsupported."]
      });
    } finally {
      log.mockRestore();
    }
  });
});

describe("CLI receipt verify", () => {
  test("parses receipt verify flags", () => {
    expect(parse(["receipt", "verify", "--receipt-file", "receipts.jsonl", "--require-signature"])).toMatchObject({
      command: "receipt",
      rest: ["verify"],
      receiptFile: "receipts.jsonl",
      requireSignature: true
    });
  });

  test("verifies readable JSONL receipt stores", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-receipt-verify-"));
    const receiptFile = join(root, "receipts.jsonl");
    const receipt = createReceipt({
      type: "job.run",
      provider: "test",
      adapter: "test",
      capabilityPath: "job.run",
      supportLevel: "native",
      startedAt: new Date("2026-01-01T00:00:00.000Z"),
      finishedAt: new Date("2026-01-01T00:00:01.000Z"),
      policy: { decision: "allowed", applied: {} }
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await writeFile(receiptFile, `${JSON.stringify(receipt)}\n`, "utf8");

      await main(["receipt", "verify", "--receipt-file", receiptFile]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        store: { readable: boolean; receiptCount: number };
        summary: { valid: boolean; checked: number; failed: number };
        receipts: Array<{ id: string; valid: boolean; schema: { valid: boolean }; signature: { status: string }; redaction: { status: string } }>;
      };

      expect(output).toMatchObject({
        store: { readable: true, receiptCount: 1 },
        summary: { valid: true, checked: 1, failed: 0 },
        receipts: [
          {
            id: receipt.id,
            valid: true,
            schema: { valid: true },
            signature: { status: "missing" },
            redaction: { status: "passed" }
          }
        ]
      });
      expect(process.exitCode).toBe(0);
    } finally {
      log.mockRestore();
      process.exitCode = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a corrupt line part-way through the store reports it unreadable with no partial results", async () => {
    // Receipts are verified while the store streams (PERF-11); a later read error must still discard the
    // reports of the receipts read before it, as reading the whole file first did.
    const root = await mkdtemp(join(tmpdir(), "capsule-receipt-verify-"));
    const receiptFile = join(root, "receipts.jsonl");
    const receipt = createReceipt({
      type: "job.run",
      provider: "test",
      adapter: "test",
      capabilityPath: "job.run",
      supportLevel: "native",
      startedAt: new Date("2026-01-01T00:00:00.000Z"),
      policy: { decision: "allowed", applied: {} }
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await writeFile(receiptFile, `${JSON.stringify(receipt)}\n{"id":"truncated\n${JSON.stringify(receipt)}\n`, "utf8");
      await main(["receipt", "verify", "--receipt-file", receiptFile]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        store: { readable: boolean; receiptCount: number; error?: string };
        summary: { valid: boolean; checked: number; failed: number };
        receipts: unknown[];
      };
      expect(output.store).toMatchObject({ readable: false, receiptCount: 0, error: `Invalid JSONL receipt at ${receiptFile}:2.` });
      expect(output.summary).toEqual({ valid: false, checked: 0, failed: 0 });
      expect(output.receipts).toEqual([]);
      expect(process.exitCode).toBe(1);
    } finally {
      log.mockRestore();
      process.exitCode = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails receipt verification without leaking unredacted values", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-receipt-verify-"));
    const receiptFile = join(root, "receipts.jsonl");
    const receipt = {
      ...createReceipt({
        type: "job.run",
        provider: "test",
        adapter: "test",
        capabilityPath: "job.run",
        supportLevel: "native",
        startedAt: new Date("2026-01-01T00:00:00.000Z"),
        policy: { decision: "allowed", applied: {} }
      }),
      metadata: { apiKey: "secret-token" }
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await writeFile(receiptFile, `${JSON.stringify(receipt)}\n`, "utf8");

      await main(["receipt", "verify", "--receipt-file", receiptFile]);
      const outputText = String(log.mock.calls[0]?.[0]);
      const output = JSON.parse(outputText) as {
        summary: { valid: boolean; failed: number };
        receipts: Array<{ redaction: { status: string; findings: string[] } }>;
      };

      expect(output).toMatchObject({
        summary: { valid: false, failed: 1 },
        receipts: [
          {
            redaction: {
              status: "failed",
              findings: ["metadata.apiKey contains an unredacted sensitive value."]
            }
          }
        ]
      });
      expect(outputText).not.toContain("secret-token");
      expect(process.exitCode).toBe(1);
    } finally {
      log.mockRestore();
      process.exitCode = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("CLI receipt verify signature hardening", () => {
  const baseReceiptInput = {
    type: "job.run" as const,
    provider: "test",
    adapter: "test",
    capabilityPath: "job.run",
    supportLevel: "native" as const,
    startedAt: new Date("2026-01-01T00:00:00.000Z"),
    finishedAt: new Date("2026-01-01T00:00:01.000Z"),
    policy: { decision: "allowed" as const, applied: {} }
  };

  test("parses the public key and unverified-signature flags", () => {
    expect(parse(["receipt", "verify", "--receipt-file", "r.jsonl", "--public-key", "key.pub", "--allow-unverified-signatures"])).toMatchObject({
      command: "receipt",
      rest: ["verify"],
      receiptFile: "r.jsonl",
      publicKey: "key.pub",
      allowUnverifiedSignatures: true
    });
  });

  test("verifies an ed25519 signature with --public-key and rejects a forged one", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-receipt-sig-"));
    const receiptFile = join(root, "receipts.jsonl");
    const publicKeyFile = join(root, "receipts.pub");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const signer = {
      algorithm: "ed25519",
      sign: (_unsigned: unknown, payload: string) => signWithKey(null, Buffer.from(payload, "utf8"), privateKey).toString("base64")
    };
    const receipt = createReceipt(baseReceiptInput, signer);
    const forged = { ...receipt, signature: { ...receipt.signature!, value: Buffer.from("forged").toString("base64") } };
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await writeFile(publicKeyFile, publicKey.export({ type: "spki", format: "pem" }).toString(), "utf8");
      await writeFile(receiptFile, `${JSON.stringify(receipt)}\n${JSON.stringify(forged)}\n`, "utf8");

      await main(["receipt", "verify", "--receipt-file", receiptFile, "--public-key", publicKeyFile, "--require-signature"]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        summary: { valid: boolean; checked: number; failed: number };
        receipts: Array<{ valid: boolean; signature: { status: string } }>;
      };

      expect(output.summary).toMatchObject({ valid: false, checked: 2, failed: 1 });
      expect(output.receipts[0]).toMatchObject({ valid: true, signature: { status: "valid" } });
      expect(output.receipts[1]).toMatchObject({ valid: false, signature: { status: "invalid" } });
      expect(process.exitCode).toBe(1);
    } finally {
      log.mockRestore();
      process.exitCode = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("--require-signature fails a present-but-unverified signature and the escape hatch downgrades it", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-receipt-unverified-"));
    const receiptFile = join(root, "receipts.jsonl");
    const receipt = createReceipt(baseReceiptInput, { algorithm: "ed25519", sign: () => Buffer.from("anything").toString("base64") });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await writeFile(receiptFile, `${JSON.stringify(receipt)}\n`, "utf8");

      await main(["receipt", "verify", "--receipt-file", receiptFile, "--require-signature"]);
      const rejected = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        summary: { valid: boolean; failed: number };
        receipts: Array<{ valid: boolean; signature: { status: string }; notes?: string[] }>;
      };
      expect(rejected.summary).toMatchObject({ valid: false, failed: 1 });
      expect(rejected.receipts[0]).toMatchObject({ valid: false, signature: { status: "present-unverified" } });
      expect(rejected.receipts[0]?.notes?.[0]).toContain("present but unverified");
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      log.mockClear();

      await main(["receipt", "verify", "--receipt-file", receiptFile, "--require-signature", "--allow-unverified-signatures"]);
      const allowed = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        summary: { valid: boolean };
        receipts: Array<{ valid: boolean; signature: { status: string } }>;
      };
      expect(allowed.summary).toMatchObject({ valid: true });
      expect(allowed.receipts[0]).toMatchObject({ valid: true, signature: { status: "present-unverified" } });
      expect(process.exitCode).toBe(0);
    } finally {
      log.mockRestore();
      process.exitCode = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("adds a receipts: 0 note for an empty store and fails only under --require-signature", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-receipt-empty-"));
    const receiptFile = join(root, "receipts.jsonl");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await writeFile(receiptFile, "", "utf8");

      await main(["receipt", "verify", "--receipt-file", receiptFile]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        store: { readable: boolean; receiptCount: number };
        summary: { valid: boolean; checked: number };
        notes: string[];
      };
      expect(output.store).toMatchObject({ readable: true, receiptCount: 0 });
      expect(output.summary).toMatchObject({ valid: true, checked: 0 });
      expect(output.notes.some((note) => note.startsWith("receipts: 0"))).toBe(true);
      expect(process.exitCode).toBe(0);

      process.exitCode = undefined;
      log.mockClear();

      await main(["receipt", "verify", "--receipt-file", receiptFile, "--require-signature"]);
      const strict = JSON.parse(String(log.mock.calls[0]?.[0])) as { summary: { valid: boolean }; notes: string[] };
      expect(strict.summary.valid).toBe(false);
      expect(strict.notes.some((note) => note.startsWith("receipts: 0"))).toBe(true);
      expect(process.exitCode).toBe(1);
    } finally {
      log.mockRestore();
      process.exitCode = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("CLI capsule.config.json resolution", () => {
  test("fills adapter, receipt path, and policy file only when the flag is absent", () => {
    const config = { adapter: "e2b", policyFile: "capsule.policy.json", receipts: { enabled: true, path: ".capsule/receipts.jsonl" } };
    expect(applyCapsuleConfig({ rest: [] }, config)).toMatchObject({
      adapter: "e2b",
      policyFile: "capsule.policy.json",
      receiptFile: ".capsule/receipts.jsonl"
    });
    expect(applyCapsuleConfig({ rest: [], adapter: "docker", receiptFile: "flag.jsonl" }, config)).toMatchObject({
      adapter: "docker",
      receiptFile: "flag.jsonl",
      policyFile: "capsule.policy.json"
    });
  });

  test("skips the receipt path when receipts are disabled and is a no-op without a config", () => {
    expect(applyCapsuleConfig({ rest: [] }, { adapter: "e2b", receipts: { enabled: false, path: ".capsule/receipts.jsonl" } })).toMatchObject({
      adapter: "e2b"
    });
    expect(applyCapsuleConfig({ rest: [] }, { adapter: "e2b", receipts: { enabled: false, path: ".capsule/receipts.jsonl" } }).receiptFile).toBeUndefined();
    expect(applyCapsuleConfig({ rest: [], adapter: "docker" }, undefined)).toEqual({ rest: [], adapter: "docker" });
  });

  test("a command run from a directory with capsule.config.json auto-applies the configured adapter", async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), "capsule-config-apply-"));
    const previousCwd = process.cwd();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const run = (async () => {
      try {
        await writeFile(join(root, "capsule.config.json"), JSON.stringify({ adapter: "e2b" }), "utf8");
        process.chdir(root);
        await main(["capabilities", "--json"]);
        return String(log.mock.calls[0]?.[0]);
      } finally {
        process.chdir(previousCwd);
        log.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    })();
    // cwd and console belong to the whole process. A timeout does not stop this run, so the test waits for
    // it to restore them before the next test starts, and a slow run fails only this test.
    onTestFinished(async () => {
      await run.catch(() => undefined);
    });
    const output = JSON.parse(await run) as { adapter: string };
    expect(output.adapter).toBe("e2b");
  });
});

describe("CLI policy explain hardening", () => {
  test("coerces a valid spec now string and rejects an invalid one", () => {
    expect(coercePolicySpecNow("2026-01-01T00:00:00.000Z")).toEqual(new Date("2026-01-01T00:00:00.000Z"));
    expect(coercePolicySpecNow(undefined)).toBeUndefined();
    expect(() => coercePolicySpecNow("not-a-date")).toThrow(/Invalid "now"/);
    expect(() => coercePolicySpecNow({})).toThrow(/Invalid "now"/);
  });

  test("explains a policy with a string now field without crashing", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-policy-now-"));
    const specFile = join(root, "spec.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await writeFile(specFile, JSON.stringify({ now: "2026-01-01T00:00:00.000Z" }), "utf8");

      await main(["policy", "explain", "--adapter", "docker", "--capability", "job.run", "--spec-file", specFile]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as { policy: { input: { now?: string } } };
      expect(output.policy.input.now).toBe("2026-01-01T00:00:00.000Z");
    } finally {
      log.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects an invalid spec now with a clear error", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-policy-now-bad-"));
    const specFile = join(root, "spec.json");
    try {
      await writeFile(specFile, JSON.stringify({ now: "yesterday" }), "utf8");
      await expect(main(["policy", "explain", "--adapter", "docker", "--capability", "job.run", "--spec-file", specFile])).rejects.toThrow(/Invalid "now"/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("redacts credential-shaped values in approval.reason and resource fields", () => {
    const explanation = explainPolicy(
      { secrets: { redactFromLogs: true, redactionProfile: "strict" } },
      {
        approval: { approved: true, reason: "rotate ghp_0123456789abcdefghijABCDEFGHIJ0123456789" },
        resource: { type: "job", name: "job sk_live_0123456789abcdefghijklmn", id: "id-1", path: "/tmp/x" }
      }
    );
    const redacted = redactPolicyExplanation(explanation);
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain("ghp_0123456789abcdefghijABCDEFGHIJ0123456789");
    expect(serialized).not.toContain("sk_live_0123456789abcdefghijklmn");
    expect(redacted.input.resource?.id).toBe("id-1");
    expect(redacted.input.resource?.path).toBe("/tmp/x");
  });
});

describe("CLI preview lifecycle", () => {
  test("parses preview create and destroy files", () => {
    expect(parse(["preview", "create", "--config-file", "preview.json", "--cleanup-file", "cleanup.json"])).toMatchObject({
      command: "preview",
      rest: ["create"],
      configFile: "preview.json",
      cleanupFile: "cleanup.json"
    });
    expect(parse(["preview", "destroy", "--cleanup-file", "cleanup.json"])).toMatchObject({
      command: "preview",
      rest: ["destroy"],
      cleanupFile: "cleanup.json"
    });
  });

  test("creates a preview from config and destroys it from the recorded cleanup plan", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-preview-cli-"));
    const configFile = join(root, "preview.json");
    const cleanupFile = join(root, "cleanup.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await writeFile(
        configFile,
        JSON.stringify({
          name: "pr-70",
          requireRealProviders: true,
          allowMockProviders: true,
          labels: { pullRequest: "70" },
          databases: [
            {
              adapter: "mock-neon",
              spec: { project: "app", name: "pr-70-db" }
            }
          ]
        }),
        "utf8"
      );

      await main(["preview", "create", "--config-file", configFile, "--cleanup-file", cleanupFile]);
      const createOutput = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        preview: { name: string; status: string; resources: Array<{ type: string; provider: string; name: string }> };
        cleanupPlan: { id: string; previewId: string; cleanupOrder: string; path: string; resourceCount: number; cleanupActionCount: number };
        receipts: Array<{ type: string; capabilityPath: string }>;
      };
      const cleanupPlanText = await readFile(cleanupFile, "utf8");
      const cleanupPlan = JSON.parse(cleanupPlanText) as {
        schema: string;
        id: string;
        previewId: string;
        cleanupOrder: string;
        actions: Array<{ actionId: string; idempotencyKey: string; reversible: boolean; capabilityPath: string; spec: Record<string, unknown> }>;
        preview: { name: string; status: string };
        resources: Array<{
          kind: string;
          provider: string;
          cleanupActionId?: string;
          cleanup?: { adapter: string; capabilityPath: string; idempotencyKey?: string; spec: Record<string, unknown> };
        }>;
      };

      expect(createOutput).toMatchObject({
        preview: {
          name: "pr-70",
          status: "ready",
          resources: [{ type: "database", provider: "neon", name: "pr-70-db" }]
        },
        cleanupPlan: {
          path: cleanupFile,
          resourceCount: 1,
          cleanupActionCount: 1,
          cleanupOrder: "reverse-create-order"
        },
        receipts: [
          { type: "database.branch.create", capabilityPath: "database.branchCreate" },
          { type: "preview.create", capabilityPath: "preview.create" }
        ]
      });
      expect(createOutput.cleanupPlan.id).toBe(cleanupPlan.id);
      expect(createOutput.cleanupPlan.previewId).toBe(cleanupPlan.previewId);
      expect(cleanupPlan).toMatchObject({
        schema: "capsule.cli.preview-cleanup-file.v1",
        id: createOutput.cleanupPlan.id,
        previewId: createOutput.cleanupPlan.previewId,
        cleanupOrder: "reverse-create-order",
        preview: { name: "pr-70", status: "ready" },
        actions: [
          {
            capabilityPath: "database.branchDelete",
            reversible: true,
            spec: { project: "app", branchId: "neon_branch_pr-70-db" }
          }
        ],
        resources: [
          {
            kind: "database",
            provider: "neon",
            cleanupActionId: cleanupPlan.actions[0]?.actionId,
            cleanup: {
              adapter: "mock-neon",
              capabilityPath: "database.branchDelete",
              idempotencyKey: cleanupPlan.actions[0]?.idempotencyKey,
              spec: { project: "app", branchId: "neon_branch_pr-70-db", idempotencyKey: cleanupPlan.actions[0]?.idempotencyKey }
            }
          }
        ]
      });
      expect(cleanupPlan.actions[0]?.actionId).toBe(cleanupPlan.actions[0]?.idempotencyKey);
      expect(cleanupPlanText).not.toContain("postgresql://");

      log.mockClear();
      await main(["preview", "destroy", "--cleanup-file", cleanupFile, "--yes"]);
      const destroyOutput = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        status: string;
        summary: { cleaned: number; failed: number; unsupported: number; leaked: number };
        receipts: Array<{ type: string; capabilityPath: string }>;
      };

      expect(destroyOutput).toMatchObject({
        status: "cleaned",
        summary: { cleaned: 1, failed: 0, unsupported: 0, leaked: 0 },
        receipts: [
          { type: "database.branch.delete", capabilityPath: "database.branchDelete" },
          { type: "preview.cleanup", capabilityPath: "preview.cleanup" }
        ]
      });
      expect(process.exitCode).toBe(0);
    } finally {
      log.mockRestore();
      process.exitCode = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("destroy exits 0 when only by-design-unsupported resources are left behind", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-preview-unsupported-"));
    const configFile = join(root, "preview.json");
    const cleanupFile = join(root, "cleanup.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await writeFile(
        configFile,
        JSON.stringify({
          name: "pr-88",
          requireRealProviders: true,
          allowMockProviders: true,
          databases: [{ adapter: "mock-neon", spec: { project: "app", name: "pr-88-db" } }],
          edges: [{ adapter: "mock-cloudflare", spec: { name: "web", source: { path: "./dist" } } }]
        }),
        "utf8"
      );

      await main(["preview", "create", "--config-file", configFile, "--cleanup-file", cleanupFile]);
      log.mockClear();

      await main(["preview", "destroy", "--cleanup-file", cleanupFile, "--yes"]);
      const destroyOutput = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        status: string;
        summary: { cleaned: number; partial: number; failed: number; unsupported: number; leaked: number };
        dispositions: Array<{ resource: { kind: string }; disposition: string; notes?: string[] }>;
      };

      expect(destroyOutput.status).toBe("unsupported");
      expect(destroyOutput.summary).toMatchObject({ cleaned: 1, partial: 0, failed: 0, unsupported: 1, leaked: 0 });
      const edge = destroyOutput.dispositions.find((entry) => entry.resource.kind === "edge");
      expect(edge?.disposition).toBe("unsupported");
      expect(edge?.notes?.[0]).toContain("No cleanup action");
      expect(process.exitCode).toBe(0);
    } finally {
      log.mockRestore();
      process.exitCode = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("CLI live-test planner", () => {
  test("parses the live-test provider flag", () => {
    expect(parse(["live-test", "plan", "--provider", "neon"])).toMatchObject({
      command: "live-test",
      provider: "neon",
      rest: ["plan"]
    });
    expect(parse(["live-test", "validate", "--provider", "fly"])).toMatchObject({
      command: "live-test",
      provider: "fly",
      rest: ["validate"]
    });
  });

  test("returns a safe Neon plan with project-scoped aliases and no secret values", () => {
    const plan = liveTestCommandPlan("neon");

    expect(plan).toEqual([
      expect.objectContaining({
        provider: "neon",
        testPath: "packages/neon/src/neon.live.test.ts",
        requiredEnv: ["CAPSULE_LIVE_TESTS", "NEON_API_KEY", "NEON_PROJECT_ID"],
        aliases: { NEON_PROJECT_ID: ["CAPSULE_POSTGRES_PROJECT_ID"] },
        safeCommands: [
          'CAPSULE_LIVE_TEST_COST_ACK=1 CAPSULE_LIVE_TEST_MAX_RESOURCES=1 NEON_PROJECT_ID="${NEON_PROJECT_ID:-$CAPSULE_POSTGRES_PROJECT_ID}" CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/neon/src/neon.live.test.ts'
        ]
      })
    ]);
    expect(JSON.stringify(plan)).not.toContain("secret");
    expect(JSON.stringify(plan)).not.toContain("sk_");
  });

  test("returns a safe Cloudflare plan with project-scoped aliases", () => {
    const plan = liveTestCommandPlan("cloudflare")[0];

    expect(plan).toMatchObject({
      provider: "cloudflare",
      requiredEnv: [
        "CAPSULE_LIVE_TESTS",
        "CLOUDFLARE_API_TOKEN",
        "CLOUDFLARE_ACCOUNT_ID",
        "CAPSULE_CLOUDFLARE_WORKER_NAME",
        "CAPSULE_CLOUDFLARE_LIVE_CREATE_VERSION"
      ],
      aliases: {
        CLOUDFLARE_API_TOKEN: ["CAPSULE_WORKER_API_TOKEN", "CLOUDFLARE_WORKERS_FREE_API_TOKEN"],
        CLOUDFLARE_ACCOUNT_ID: ["CAPSULE_WORKER_ACCOUNT_ID", "CLOUDFLARE_WORKERS_FREE_ACCOUNT_ID"]
      }
    });
    expect(plan.safeCommands[0]).toContain('CLOUDFLARE_API_TOKEN="${CLOUDFLARE_API_TOKEN:-$CAPSULE_WORKER_API_TOKEN}"');
    expect(plan.safeCommands[0]).toContain("pnpm vitest run packages/cloudflare/src/cloudflare.live.test.ts");
  });

  test("prints the selected live-test plan", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await main(["live-test", "plan", "--provider", "vercel"]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as Array<{ provider: string; requiredEnv: string[]; safeCommands: string[] }>;
      expect(output).toEqual([
        expect.objectContaining({
          provider: "vercel",
          requiredEnv: ["CAPSULE_LIVE_TESTS", "VERCEL_TOKEN", "CAPSULE_VERCEL_DEPLOYMENT_ID"],
          safeCommands: ["CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/vercel/src/vercel.live.test.ts"]
        })
      ]);
    } finally {
      log.mockRestore();
    }
  });

  test("rejects unknown live-test providers", () => {
    expect(() => liveTestCommandPlan("unknown")).toThrow('Unknown live-test provider "unknown"');
  });

  test("validates live-test env and blocks billable providers without cost acknowledgement", () => {
    const report = createLiveEnvironmentValidationReport({
      provider: "fly",
      env: {
        CAPSULE_LIVE_TESTS: "1",
        FLY_API_TOKEN: "secret-token",
        FLY_APP_NAME: "capsule-app",
        CAPSULE_FLY_IMAGE: "registry.example/app:latest"
      }
    });

    expect(report.providers).toEqual([
      expect.objectContaining({
        provider: "fly",
        status: "blocked",
        liveTestEnabled: true,
        costRisk: "billable",
        configuredEnv: ["CAPSULE_LIVE_TESTS", "FLY_API_TOKEN", "FLY_APP_NAME", "CAPSULE_FLY_IMAGE"],
        missingEnv: [],
        missingCostEnv: ["CAPSULE_LIVE_TEST_COST_ACK"],
        missingResourceLimitEnv: ["CAPSULE_LIVE_TEST_MAX_RESOURCES"]
      })
    ]);
    expect(JSON.stringify(report)).not.toContain("secret-token");
  });

  test("validates billable live-test max resource count", () => {
    const report = createLiveEnvironmentValidationReport({
      provider: "fly",
      env: {
        CAPSULE_LIVE_TESTS: "1",
        FLY_API_TOKEN: "secret-token",
        FLY_APP_NAME: "capsule-app",
        CAPSULE_FLY_IMAGE: "registry.example/app:latest",
        CAPSULE_LIVE_TEST_COST_ACK: "1",
        CAPSULE_LIVE_TEST_MAX_RESOURCES: "0"
      }
    });

    expect(report.providers).toEqual([
      expect.objectContaining({
        provider: "fly",
        status: "blocked",
        costAcknowledged: true,
        resourceLimit: {
          env: "CAPSULE_LIVE_TEST_MAX_RESOURCES",
          required: 1,
          configured: 0,
          satisfied: false
        },
        missingCostEnv: [],
        missingResourceLimitEnv: ["CAPSULE_LIVE_TEST_MAX_RESOURCES"]
      })
    ]);
  });

  test("validates read-only live tests without cost acknowledgement", () => {
    const report = createLiveEnvironmentValidationReport({
      provider: "vercel",
      env: {
        CAPSULE_LIVE_TESTS: "1",
        VERCEL_TOKEN: "secret-vercel",
        CAPSULE_VERCEL_DEPLOYMENT_ID: "dpl_123"
      }
    });

    expect(report.providers).toEqual([
      expect.objectContaining({
        provider: "vercel",
        status: "ready",
        costRisk: "read-only",
        costAcknowledged: true,
        missingEnv: [],
        missingCostEnv: []
      })
    ]);
    expect(JSON.stringify(report)).not.toContain("secret-vercel");
  });

  test("blocks CI live-test validation without explicit opt-in", () => {
    const blocked = createLiveEnvironmentValidationReport({
      provider: "vercel",
      env: {
        CI: "true",
        CAPSULE_LIVE_TESTS: "1",
        VERCEL_TOKEN: "secret-vercel",
        CAPSULE_VERCEL_DEPLOYMENT_ID: "dpl_123"
      }
    });

    expect(blocked.providers[0]).toMatchObject({
      provider: "vercel",
      status: "blocked",
      missingCiOptInEnv: ["CAPSULE_LIVE_TEST_CI_OPT_IN"],
      ciOptInLabel: "capsule:live-tests"
    });
    expect(blocked.providers[0]?.notes).toContain("Set CAPSULE_LIVE_TEST_CI_OPT_IN=1 or apply the capsule:live-tests label before running live tests in CI.");

    const ready = createLiveEnvironmentValidationReport({
      provider: "vercel",
      env: {
        CI: "true",
        CAPSULE_LIVE_TEST_CI_OPT_IN: "1",
        CAPSULE_LIVE_TESTS: "1",
        VERCEL_TOKEN: "secret-vercel",
        CAPSULE_VERCEL_DEPLOYMENT_ID: "dpl_123"
      }
    });

    expect(ready.providers[0]).toMatchObject({
      provider: "vercel",
      status: "ready",
      configuredEnv: ["CAPSULE_LIVE_TESTS", "VERCEL_TOKEN", "CAPSULE_VERCEL_DEPLOYMENT_ID", "CAPSULE_LIVE_TEST_CI_OPT_IN"],
      missingCiOptInEnv: []
    });
    expect(JSON.stringify(ready)).not.toContain("secret-vercel");
  });

  test("blocks CI live-test validation for untrusted forks even with opt-in", () => {
    const report = createLiveEnvironmentValidationReport({
      provider: "vercel",
      env: {
        CI: "true",
        CAPSULE_LIVE_TEST_UNTRUSTED_FORK: "1",
        CAPSULE_LIVE_TEST_CI_OPT_IN: "1",
        CAPSULE_LIVE_TESTS: "1",
        VERCEL_TOKEN: "secret-vercel",
        CAPSULE_VERCEL_DEPLOYMENT_ID: "dpl_123"
      }
    });

    expect(report.providers[0]).toMatchObject({
      provider: "vercel",
      status: "blocked",
      ciUntrustedFork: true,
      missingCiOptInEnv: []
    });
    expect(report.providers[0]?.notes).toContain("Live tests are disabled for untrusted fork pull requests.");
    expect(JSON.stringify(report)).not.toContain("secret-vercel");
  });

  test("validates quarantined flaky live tests with revalidation metadata", () => {
    const quarantine = {
      reason: "provider control plane intermittently returns 503",
      lastObservedFailure: "2026-05-30T10:00:00Z",
      owner: "runtime-team",
      revalidationCommand: "CAPSULE_LIVE_TEST_REVALIDATE_FLAKY=1 CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/fly/src/fly.live.test.ts"
    };
    const report = createLiveEnvironmentValidationReport({
      provider: "fly",
      plans: [
        {
          provider: "fly",
          testPath: "packages/fly/src/fly.live.test.ts",
          requiredEnv: ["CAPSULE_LIVE_TESTS", "FLY_API_TOKEN", "FLY_APP_NAME"],
          optionalEnv: [],
          costRisk: "billable",
          costAcknowledgementEnv: "CAPSULE_LIVE_TEST_COST_ACK",
          safeCommands: ["CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/fly/src/fly.live.test.ts"],
          quarantine,
          notes: []
        }
      ],
      env: {
        CAPSULE_LIVE_TESTS: "1",
        FLY_API_TOKEN: "secret-token",
        FLY_APP_NAME: "capsule-app",
        CAPSULE_LIVE_TEST_COST_ACK: "1",
        CAPSULE_LIVE_TEST_MAX_RESOURCES: "1"
      }
    });

    expect(report.providers[0]).toMatchObject({
      provider: "fly",
      status: "quarantined",
      quarantine,
      quarantineRevalidationEnv: "CAPSULE_LIVE_TEST_REVALIDATE_FLAKY"
    });
    expect(report.providers[0]?.notes).toContain(
      "Quarantined flaky live test: provider control plane intermittently returns 503. Owner: runtime-team. Last observed failure: 2026-05-30T10:00:00Z. Revalidate with: CAPSULE_LIVE_TEST_REVALIDATE_FLAKY=1 CAPSULE_LIVE_TESTS=1 pnpm vitest run packages/fly/src/fly.live.test.ts"
    );
    expect(JSON.stringify(report)).not.toContain("secret-token");
  });

  test("prints the selected live-test environment validation report", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const envKeys = ["CAPSULE_LIVE_TESTS", "NEON_API_KEY", "NEON_PROJECT_ID", "CAPSULE_POSTGRES_PROJECT_ID", "CAPSULE_LIVE_TEST_COST_ACK"];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    try {
      for (const key of envKeys) {
        delete process.env[key];
      }
      await main(["live-test", "validate", "--provider", "neon"]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as ReturnType<typeof createLiveEnvironmentValidationReport>;
      expect(output.providers[0]).toMatchObject({
        provider: "neon",
        status: "blocked"
      });
      expect(process.exitCode).toBe(1);
    } finally {
      for (const key of envKeys) {
        if (previousEnv[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previousEnv[key];
        }
      }
      log.mockRestore();
      process.exitCode = undefined;
    }
  });
});

describe("CLI provider verification matrix", () => {
  test("parses verify providers", () => {
    expect(parse(["verify", "providers", "--provider", "neon"])).toMatchObject({
      command: "verify",
      provider: "neon",
      rest: ["providers"]
    });
  });

  test("reports Docker availability and provider credential readiness without secrets", async () => {
    const report = await createProviderVerificationReport({
      env: {
        CAPSULE_LIVE_TESTS: "1",
        NEON_API_KEY: "secret-neon",
        CAPSULE_POSTGRES_PROJECT_ID: "secret-project"
      },
      dockerCheck: async () => true
    });

    expect(report.providers.find((entry) => entry.provider === "docker")).toMatchObject({
      provider: "docker",
      status: "passed",
      missingEnv: []
    });
    expect(report.providers.find((entry) => entry.provider === "neon")).toMatchObject({
      provider: "neon",
      status: "ready",
      liveTestEnabled: true,
      configuredEnv: ["NEON_API_KEY", "CAPSULE_POSTGRES_PROJECT_ID"],
      missingEnv: []
    });
    expect(JSON.stringify(report)).not.toContain("secret-neon");
    expect(JSON.stringify(report)).not.toContain("secret-project");
  });

  test("reports missing credentials for a selected provider", async () => {
    const report = await createProviderVerificationReport({
      provider: "vercel",
      env: {},
      dockerCheck: async () => true
    });

    expect(report.providers).toEqual([
      expect.objectContaining({
        provider: "vercel",
        status: "missing",
        liveTestEnabled: false,
        missingEnv: ["VERCEL_TOKEN", "CAPSULE_VERCEL_DEPLOYMENT_ID"],
        notes: expect.arrayContaining(["Set CAPSULE_LIVE_TESTS=1 before running the safe command."])
      })
    ]);
  });

  test("prints the provider verification report", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await main(["verify", "providers", "--provider", "neon"]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as Awaited<ReturnType<typeof createProviderVerificationReport>>;
      expect(output.providers[0]?.provider).toBe("neon");
    } finally {
      log.mockRestore();
      process.exitCode = undefined;
    }
  });
});

describe("CLI service lifecycle parsing", () => {
  test("Cloud Run deploy JSON and HTTP errors keep failure codes without provider diagnostic text", async () => {
    const sentinel = "synthetic-inline-value-echoed-by-provider";
    const operation = { name: "operations/deploy", done: true, error: { code: 3, message: sentinel, details: [{ description: sentinel }] } };
    const fetchFixture = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ name: operation.name, done: false }))
      .mockResolvedValueOnce(Response.json(operation))
      .mockResolvedValueOnce(Response.json({ error: { code: 400, message: sentinel } }, { status: 400 }));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("GOOGLE_OAUTH_ACCESS_TOKEN", "test-access-token");
    vi.stubGlobal("fetch", fetchFixture);
    try {
      const args = [
        "service",
        "deploy",
        "--adapter",
        "cloud-run",
        "--project-id",
        "proj",
        "--location",
        "us-central1",
        "--name",
        "api",
        "--image",
        "fixture/api",
        "--json"
      ];
      await runCli(args);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
        status: "failed",
        metadata: { operation: { name: operation.name, error: { code: 3 } } }
      });
      expect(await runCli(args)).not.toBe(0);
      expect(error.mock.calls[0]?.[0]).toContain("HTTP status 400");
      expect(JSON.stringify([log.mock.calls, error.mock.calls])).not.toContain(sentinel);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      log.mockRestore();
      error.mockRestore();
      process.exitCode = undefined;
    }
  });

  test("Cloud Run deploy sends native secret references and deploy/status JSON omits inline values", async () => {
    const serviceName = "projects/proj/locations/us-central1/services/api";
    const secretEnv = [
      { name: "TOKEN", valueSource: { secretKeyRef: { secret: "projects/123456789/secrets/test-token", version: "2" } } },
      { name: "SECOND", valueSource: { secretKeyRef: { secret: "local-secret", version: "latest" } } }
    ];
    const service = {
      name: serviceName,
      template: { containers: [{ image: "fixture/api", env: [{ name: "INLINE", value: "synthetic-private-value" }, ...secretEnv] }] }
    };
    const provider = vi.fn(async (_input: string, init?: RequestInit) =>
      Response.json(init?.method === "POST" ? { name: "operations/deploy", done: true, response: service } : service)
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.stubEnv("GOOGLE_OAUTH_ACCESS_TOKEN", "test-access-token");
    vi.stubGlobal("fetch", provider);
    try {
      const options = ["--adapter", "cloud-run", "--project-id", "proj", "--location", "us-central1", "--json"];
      await main([
        "service",
        "deploy",
        ...options,
        "--name",
        "api",
        "--image",
        "fixture/api",
        "--secret-env",
        "TOKEN=projects/123456789/secrets/test-token:2",
        "--secret-env",
        "SECOND=local-secret:latest"
      ]);
      await main(["service", "status", ...options, "--id", "api"]);
      const requestBody = JSON.parse(String(provider.mock.calls[0]?.[1]?.body));
      expect(requestBody.template.containers[0].env).toEqual(secretEnv);
      expect(new Headers(provider.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer test-access-token");
      expect(log.mock.calls).toHaveLength(2);
      expect(JSON.stringify(log.mock.calls)).not.toContain("synthetic-private-value");
      expect(JSON.stringify(log.mock.calls)).toContain("secretKeyRef");
      await expect(main(["service", "status", ...options, "--id", "api", "--secret-env", "SECOND=local-secret:latest"])).rejects.toThrow(
        "requires service deploy --adapter cloud-run"
      );
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      log.mockRestore();
    }
  });

  test("parses service status and delete flags", () => {
    expect(parse(["service", "status", "--adapter", "cloud-run", "--id", "api"])).toMatchObject({
      command: "service",
      adapter: "cloud-run",
      id: "api",
      rest: ["status"]
    });
    expect(parse(["service", "delete", "--adapter", "ecs", "--id", "api", "--force", "--reason", "cleanup"])).toMatchObject({
      command: "service",
      adapter: "ecs",
      id: "api",
      force: true,
      reason: "cleanup",
      rest: ["delete"]
    });
  });

  test("parses Azure Container Apps service lifecycle commands", () => {
    expect(parse(["service", "status", "--adapter", "azure-container-apps", "--id", "api"])).toMatchObject({
      command: "service",
      adapter: "azure-container-apps",
      id: "api",
      rest: ["status"]
    });
    expect(parse(["service", "delete", "--adapter", "azure-container-apps", "--id", "api", "--reason", "cleanup"])).toMatchObject({
      command: "service",
      adapter: "azure-container-apps",
      id: "api",
      reason: "cleanup",
      rest: ["delete"]
    });
  });
});

describe("CLI job lifecycle parsing", () => {
  test("parses job status and cancel flags", () => {
    expect(parse(["job", "status", "--adapter", "cloud-run", "--id", "exec-1"])).toMatchObject({
      command: "job",
      adapter: "cloud-run",
      id: "exec-1",
      rest: ["status"]
    });
    expect(parse(["job", "cancel", "--adapter", "ecs", "--id", "task-1", "--reason", "cleanup"])).toMatchObject({
      command: "job",
      adapter: "ecs",
      id: "task-1",
      reason: "cleanup",
      rest: ["cancel"]
    });
  });

  test("parses Azure Container Apps job lifecycle commands", () => {
    expect(parse(["job", "status", "--adapter", "azure-container-apps", "--id", "job-execution"])).toMatchObject({
      command: "job",
      adapter: "azure-container-apps",
      id: "job-execution",
      rest: ["status"]
    });
    expect(parse(["job", "cancel", "--adapter", "azure-container-apps", "--id", "job-execution", "--reason", "cleanup"])).toMatchObject({
      command: "job",
      adapter: "azure-container-apps",
      id: "job-execution",
      reason: "cleanup",
      rest: ["cancel"]
    });
  });
});

describe("CLI doctor provider filter", () => {
  test("filters provider credential diagnostics with --provider", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await main(["doctor", "--provider", "neon", "--json"]);
      const report = JSON.parse(String(log.mock.calls[0]?.[0])) as Awaited<ReturnType<typeof createDoctorReport>>;
      expect(report.providers).toHaveLength(1);
      expect(report.providers[0]?.provider).toBe("neon");
    } finally {
      log.mockRestore();
      process.exitCode = undefined;
    }
  });
});

describe("CLI receipt inspect", () => {
  test("parses receipt inspect flags", () => {
    expect(parse(["receipt", "inspect", "--receipt-file", "receipts.jsonl", "--id", "rcpt_1"])).toMatchObject({
      command: "receipt",
      rest: ["inspect"],
      receiptFile: "receipts.jsonl",
      id: "rcpt_1"
    });
  });

  test("pretty-prints stored receipts and filters by id", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-receipt-inspect-"));
    const receiptFile = join(root, "receipts.jsonl");
    const first = createReceipt({
      type: "job.run",
      provider: "test",
      adapter: "test",
      capabilityPath: "job.run",
      supportLevel: "native",
      startedAt: new Date("2026-01-01T00:00:00.000Z"),
      policy: { decision: "allowed", applied: {} }
    });
    const second = createReceipt({
      type: "sandbox.create",
      provider: "test",
      adapter: "test",
      capabilityPath: "sandbox.create",
      supportLevel: "native",
      startedAt: new Date("2026-01-01T00:00:02.000Z"),
      policy: { decision: "allowed", applied: {} }
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await writeFile(receiptFile, `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`, "utf8");

      await main(["receipt", "inspect", "--receipt-file", receiptFile]);
      const all = JSON.parse(String(log.mock.calls[0]?.[0])) as { store: { path: string; receiptCount: number }; receipts: Array<{ id: string }> };
      expect(all.store.receiptCount).toBe(2);
      expect(all.receipts.map((receipt) => receipt.id)).toEqual([first.id, second.id]);

      log.mockClear();
      await main(["receipt", "inspect", "--receipt-file", receiptFile, "--id", second.id]);
      const filtered = JSON.parse(String(log.mock.calls[0]?.[0])) as { receipts: Array<{ id: string; type: string }> };
      expect(filtered.receipts).toHaveLength(1);
      expect(filtered.receipts[0]).toMatchObject({ id: second.id, type: "sandbox.create" });
    } finally {
      log.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects an unknown receipt id", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-receipt-inspect-"));
    const receiptFile = join(root, "receipts.jsonl");
    try {
      await writeFile(receiptFile, "", "utf8");
      await expect(main(["receipt", "inspect", "--receipt-file", receiptFile, "--id", "missing"])).rejects.toThrow('No receipt with id "missing"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("CLI preset catalog", () => {
  test("parses preset list and explain", () => {
    expect(parse(["preset", "list", "--json"])).toMatchObject({ command: "preset", rest: ["list"], json: true });
    expect(parse(["preset", "explain", "node-sandbox"])).toMatchObject({ command: "preset", rest: ["explain", "node-sandbox"] });
  });

  test("lists presets as a table and as json", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await main(["preset", "list"]);
      const table = String(log.mock.calls[0]?.[0]);
      expect(table).toContain("node-sandbox");
      expect(table).toContain("@capsule-sdk/presets");
      expect(() => JSON.parse(table)).toThrow();

      log.mockClear();
      await main(["preset", "list", "--json"]);
      const entries = JSON.parse(String(log.mock.calls[0]?.[0])) as Array<{ id: string }>;
      expect(entries.some((entry) => entry.id === "cloudflare-neon-preview")).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  test("explains a single preset and rejects unknown ids", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await main(["preset", "explain", "cost-limited-preview"]);
      const entry = JSON.parse(String(log.mock.calls[0]?.[0])) as { id: string; package: string; capabilityPaths: string[] };
      expect(entry).toMatchObject({ id: "cost-limited-preview", package: "@capsule-sdk/core" });
      expect(entry.capabilityPaths).toContain("preview.create");

      await expect(main(["preset", "explain", "does-not-exist"])).rejects.toThrow('Unknown preset "does-not-exist"');
      await expect(main(["preset", "explain"])).rejects.toThrow("Missing preset id");
    } finally {
      log.mockRestore();
    }
  });
});

describe("CLI preview plan", () => {
  test("parses preview plan flags", () => {
    expect(parse(["preview", "plan", "--config-file", "preview.json"])).toMatchObject({
      command: "preview",
      rest: ["plan"],
      configFile: "preview.json"
    });
  });

  test("produces a side-effect-free dry-run report from a preview config", async () => {
    const root = await mkdtemp(join(tmpdir(), "capsule-preview-plan-"));
    const configFile = join(root, "preview.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await writeFile(
        configFile,
        JSON.stringify({
          name: "pr-90",
          allowMockProviders: true,
          databases: [{ adapter: "mock-neon", spec: { project: "app", name: "pr-90-db" } }]
        }),
        "utf8"
      );

      await main(["preview", "plan", "--config-file", configFile]);
      const report = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        plan: { name: string; resources: Array<{ kind: string }> };
        validation: { ok: boolean };
        receipt: { type: string; resource: { status: string } };
      };

      expect(report.plan.name).toBe("pr-90");
      expect(report.plan.resources.map((resource) => resource.kind)).toEqual(["database"]);
      expect(report.validation.ok).toBe(true);
      expect(report.receipt).toMatchObject({ type: "preview.create", resource: { status: "ready" } });
      expect(process.exitCode).toBe(0);
    } finally {
      log.mockRestore();
      process.exitCode = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });
});
