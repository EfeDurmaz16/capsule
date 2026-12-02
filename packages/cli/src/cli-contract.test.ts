// The CLI contract in docs/cli.md, asserted through the real entry point: exit codes, what each stream
// holds, strict parsing, --json, consent without a terminal, and color. Each case starts the CLI as a child
// (source under tsx) from an empty scratch directory with a fake `docker` on PATH, so no container runs and
// no provider is contacted. stdin is a pipe, so every child runs non-interactive.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const entry = realpathSync(fileURLToPath(new URL("./index.ts", import.meta.url)));
const tsx = createRequire(import.meta.url).resolve("tsx");
const sourcePathMap = fileURLToPath(new URL("../../../tsconfig.typecheck.json", import.meta.url));
const packedCli = process.env.CAPSULE_TEST_CLI_BIN;
const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

// `docker run` prints one line to each stream and exits 3, like a failing program would.
const fakeDocker = `#!/bin/sh
printf '%s\\n' "$*" >> "$CAPSULE_FAKE_DOCKER_LOG"
case "$1" in
  version) printf '27.0.0\\n' ;;
  run) printf 'program-out\\n'; printf 'program-err\\n' >&2; exit 3 ;;
  create) printf 'fixture-container\\n' ;;
  start) printf '%s\\n' "$2" ;;
  exec) shift 2; printf '%s\\n' "$@"; exit "\${CAPSULE_FAKE_DOCKER_EXEC_STATUS:-0}" ;;
  rm) printf '%s\\n' "$3" ;;
  *) exit 93 ;;
esac
`;

const root = mkdtempSync(join(tmpdir(), "capsule-cli-contract-"));
const callLog = join(root, "docker-calls.txt");
writeFileSync(join(root, "docker"), fakeDocker, "utf8");
chmodSync(join(root, "docker"), 0o755);
afterAll(() => rmSync(root, { recursive: true, force: true }));

function capsule(args: string[], env: Record<string, string> = {}, cwd = root) {
  writeFileSync(callLog, "", "utf8");
  const base: Record<string, string | undefined> = { ...process.env, CI: undefined, NO_COLOR: undefined, FORCE_COLOR: undefined };
  const result = spawnSync(process.execPath, [...(packedCli ? [packedCli] : ["--import", tsx, entry]), ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...base,
      TSX_TSCONFIG_PATH: sourcePathMap,
      PATH: `${root}:/usr/bin:/bin`,
      CAPSULE_FAKE_DOCKER_LOG: callLog,
      CAPSULE_STATE_DIR: join(root, "state"),
      ...env
    }
  });
  const dockerCalls = readFileSync(callLog, "utf8").split("\n").filter(Boolean);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, dockerCalls };
}

describe.skipIf(process.platform === "win32")("capsule CLI contract", () => {
  it("lists the 15 model scenarios without reading config or invoking Docker", () => {
    const cwd = join(root, "emulate-config");
    mkdirSync(cwd);
    writeFileSync(join(cwd, "capsule.config.json"), "{");

    const result = capsule(["emulate", "list", "--json"], {}, cwd);
    expect(result).toMatchObject({ status: 0, stderr: "", dockerCalls: [] });
    const report = JSON.parse(result.stdout);
    expect(Object.keys(report.modes)).toEqual(["model", "provider-http", "runtime"]);
    expect(report.providers.map((entry: { provider: string }) => entry.provider)).toEqual([
      "azure-container-apps",
      "cloud-run",
      "cloudflare",
      "daytona",
      "docker",
      "e2b",
      "ec2",
      "ecs",
      "fly",
      "gce",
      "kubernetes",
      "lambda",
      "modal",
      "neon",
      "vercel"
    ]);
    expect(report.providers.find((entry: { provider: string }) => entry.provider === "gce")).toEqual({
      provider: "gce",
      operations: ["machine.create", "machine.status", "machine.destroy"],
      providerHttpOperations: ["machine.status"],
      evidence: { model: "available", "provider-http": "available", runtime: "unsupported" }
    });
  });

  it("lists only the selected provider and refuses unknown providers or modes", () => {
    const list = capsule(["emulate", "list", "--provider", "vercel", "--json"]);
    expect(list).toMatchObject({ status: 0, stderr: "", dockerCalls: [] });
    expect(JSON.parse(list.stdout).providers).toEqual([
      {
        provider: "vercel",
        operations: ["edge.deploy"],
        providerHttpOperations: ["edge.deploy", "edge.status"],
        evidence: { model: "available", "provider-http": "available", runtime: "unsupported" }
      }
    ]);

    const invalid = capsule(["emulate", "run", "--provider", "__proto__", "--json"]);
    expect(invalid).toMatchObject({ status: 2, stdout: "", dockerCalls: [] });
    const next = [{ command: "capsule emulate list", argv: ["capsule", "emulate", "list"] }];
    expect(JSON.parse(invalid.stderr)).toMatchObject({ reason: "invalid_arguments", next });
    const missing = capsule(["emulate", "run", "--json"]);
    expect(missing).toMatchObject({ status: 2, stdout: "", dockerCalls: [] });
    expect(JSON.parse(missing.stderr)).toMatchObject({ reason: "missing_value", next });

    const badMode = capsule(["emulate", "run", "--provider", "vercel", "--mode", "live", "--json"]);
    expect(badMode).toMatchObject({ status: 2, stdout: "", dockerCalls: [] });
    expect(JSON.parse(badMode.stderr)).toMatchObject({ reason: "invalid_arguments" });

    const notForList = capsule(["emulate", "list", "--mode", "model", "--json"]);
    expect(notForList).toMatchObject({ status: 2, stdout: "", dockerCalls: [] });
    expect(JSON.parse(notForList.stderr)).toMatchObject({ reason: "unknown_option" });
  });

  it("refuses unavailable runtime evidence without falling back to the model", () => {
    const result = capsule(["emulate", "run", "--provider", "gce", "--mode", "runtime", "--json"]);
    expect(result).toMatchObject({ status: 1, stdout: "", dockerCalls: [] });
    expect(JSON.parse(result.stderr)).toMatchObject({ reason: "unsupported_capability" });
  });

  it("uses model evidence by default and does not start Docker", () => {
    const result = capsule(["emulate", "run", "--provider", "docker", "--json"]);
    expect(result).toMatchObject({ status: 0, stderr: "", dockerCalls: [] });
    expect(JSON.parse(result.stdout)).toMatchObject({
      provider: "docker",
      evidence: "model",
      operations: ["sandbox.create", "sandbox.fileWrite", "sandbox.fileRead", "sandbox.exec", "sandbox.destroy"],
      cleanup: "model-destroyed"
    });
  });

  it("--version prints only the version, at any depth", () => {
    expect(capsule(["--version"])).toMatchObject({ status: 0, stdout: `${version}\n`, stderr: "" });
    expect(capsule(["run", "--version"])).toMatchObject({ status: 0, stdout: `${version}\n` });
    expect(JSON.parse(capsule(["--version", "--json"]).stdout)).toEqual({ version });
  });

  it("an unknown command is a usage error (exit 2) with a one-line hint, not help and exit 0", () => {
    const result = capsule(["deploy"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim().split("\n")).toEqual(['Error: Unknown command "deploy".', "Run capsule --help for usage."]);
  });

  it("an unknown option fails before any work and never falls back to the default adapter", () => {
    const typo = capsule(["capabilities", "--adaptr", "mock-e2b"]);
    expect(typo.status).toBe(2);
    expect(typo.stdout).toBe("");
    expect(typo.stderr).toContain("Unknown option --adaptr for capsule capabilities.");
    expect(typo.stderr).toContain("Did you mean --adapter?");

    const run = capsule(["run", "--adaptr", "e2b", "--", "node", "job.js"]);
    expect(run.status).toBe(2);
    expect(run.dockerCalls).toEqual([]);
  });

  it("uses the same ECS capability report from qualified and legacy adapter names", () => {
    const flags = ["--cluster", "demo", "--task-definition", "demo:1", "--container-name", "main", "--json"];
    const legacy = capsule(["capabilities", "--adapter", "ecs", ...flags]);
    expect(legacy.status).toBe(0);
    const qualified = capsule(["capabilities", "--adapter", "aws.ecs", ...flags]);
    expect(qualified).toEqual(legacy);
    expect(JSON.parse(qualified.stdout).adapter).toBe("ecs");

    const dir = mkdtempSync(join(root, "qualified-adapter-"));
    writeFileSync(join(dir, "capsule.config.json"), '{"adapter":"aws.ecs"}', "utf8");
    expect(capsule(["capabilities", ...flags], {}, dir)).toEqual(legacy);
    expect(capsule(["capabilities", "--adapter", "ecs", ...flags], {}, dir)).toEqual(legacy);
  });

  it("discovers GCE without offering it as a runnable CLI adapter", () => {
    const discovery = capsule(["adapter", "namespaces", "--json"]);
    expect(discovery.status).toBe(0);
    expect(JSON.parse(discovery.stdout).targets).toContainEqual({ target: "gcp.gce", adapter: "gce", sdkPackage: "@capsule-sdk/gce", cli: false });

    const dir = mkdtempSync(join(root, "unconfigured-discovery-"));
    writeFileSync(join(dir, "capsule.config.json"), '{"adapter":', "utf8");
    expect(capsule(["adapter", "namespaces", "--json"], {}, dir)).toEqual(discovery);

    const execution = capsule(["run", "--adapter", "gcp.gce", "--", "node", "job.js"]);
    expect(execution).toMatchObject({ status: 2, stdout: "", dockerCalls: [] });
    expect(execution.stderr).toContain('Adapter "gcp.gce" is SDK-only. Use @capsule-sdk/gce.');
  });

  it("discovers the Docker sandbox schema with no Docker access or valid project config", () => {
    const dir = mkdtempSync(join(root, "sandbox-schema-"));
    writeFileSync(join(dir, "capsule.config.json"), "{invalid");
    const schema = capsule(["sandbox", "schema", "--adapter", "docker", "--json"], {}, dir);
    expect(schema).toMatchObject({ status: 0, stderr: "", dockerCalls: [] });
    expect(JSON.parse(schema.stdout)).toMatchObject({
      additionalProperties: false,
      required: ["image", "command"],
      properties: { command: { minItems: 1, prefixItems: [{ minLength: 1 }] } }
    });
    expect(capsule(["sandbox", "schema", "--adapter", "ecs", "--json"], {}, dir)).toMatchObject({ status: 2, dockerCalls: [] });
  });

  it("rejects conflicting flags and invalid Docker sandbox files before calling Docker", () => {
    const dir = mkdtempSync(join(root, "sandbox-rejected-"));
    const args = ["sandbox", "--adapter", "docker", "--config-file", "sandbox.json", "--json"];
    for (const [extra, message] of [
      [["--image", "other:fixture"], "cannot be combined with --image"],
      [["--cluster", "unsupported"], "cannot be combined with --cluster"],
      [["--", "echo"], "cannot be combined with a command after --"]
    ] as const) {
      const run = capsule([...args, ...extra], {}, dir);
      expect(run).toMatchObject({ status: 2, stdout: "", dockerCalls: [] });
      expect(run.stderr).toContain(message);
    }
    expect(capsule(["sandbox", "--config-file", "sandbox.json", "--json"], {}, dir)).toMatchObject({ status: 2, dockerCalls: [] });
    for (const invalid of [
      { cwd: "/var/tmp" },
      { image: "--network=host" },
      { image: "https://registry.example/image" },
      { command: "echo hi" },
      { command: [] },
      { command: [""] },
      { command: ["echo", "invalid\u0000argument"] }
    ]) {
      writeFileSync(join(dir, "sandbox.json"), JSON.stringify({ image: "node:22", command: ["echo"], ...invalid }));
      const run = capsule(args, {}, dir);
      expect(run).toMatchObject({ status: 2, stdout: "", dockerCalls: [] });
      expect(run.stderr).toContain("invalid_config");
    }
  });

  it("preserves literal argv and destroys the request sandbox on success and command failure", () => {
    const dir = mkdtempSync(join(root, "sandbox-lifecycle-"));
    const args = ["sandbox", "--adapter", "docker", "--config-file", "sandbox.json", "--json"];
    const command = ["fixture-program", "two words", "", "$HOME", "--literal-option"];
    writeFileSync(join(dir, "sandbox.json"), JSON.stringify({ image: "node:22", command }));
    for (const exitCode of [0, 7]) {
      const run = capsule(args, { CAPSULE_FAKE_DOCKER_EXEC_STATUS: String(exitCode) }, dir);
      expect(run).toMatchObject({ status: exitCode, stderr: "" });
      expect(JSON.parse(run.stdout)).toMatchObject({ job: { exitCode, command, stdout: command.join("\n") + "\n" } });
      const lifecycle = run.dockerCalls.filter((call) => !call.startsWith("version "));
      expect(lifecycle.map((call) => call.split(" ")[0])).toEqual(["create", "start", "exec", "rm"]);
      expect(lifecycle[0]).toContain("capsule_job=");
      expect(lifecycle[1]).toBe("start fixture-container");
      expect(lifecycle[2]).toMatch(/^exec fixture-container /);
      expect(lifecycle[3]).toBe("rm -f fixture-container");
    }
    const legacy = capsule(["sandbox", "--", "fixture-program", "legacy"], {}, dir);
    expect(legacy).toMatchObject({ status: 0, stdout: "fixture-program\nlegacy\n" });
    expect(legacy.dockerCalls.at(-1)).toBe("rm -f fixture-container");
  });

  it("strict arguments: stray tokens never join a container command, and options a command does not read fail", () => {
    const stray = capsule(["run", "--image", "busybox", "echo", "hi"]);
    expect(stray.status).toBe(2);
    expect(stray.stderr).toContain("Put the command to run after --.");
    expect(stray.dockerCalls).toEqual([]);
    expect(capsule(["doctor", "--image", "busybox"]).status).toBe(2);
    expect(capsule(["receipt", "frobnicate"]).status).toBe(2);
  });

  it("run keeps the program's stdout and stderr apart and exits with its code; the receipt stays off stdout", () => {
    const result = capsule(["run", "--image", "busybox", "--", "sh", "-c", "work"]);
    expect(result.status).toBe(3);
    expect(result.stdout).toBe("program-out\n");
    expect(result.stderr).toContain("program-err\n");
    expect(result.stderr).toMatch(/capsule: ran on docker, exit 3, receipt \S+/);
    expect(result.dockerCalls.filter((line) => line.startsWith("run "))).toHaveLength(1);
  });

  it("run --json prints one JSON document on stdout and nothing on stderr", () => {
    const result = capsule(["run", "--json", "--image", "busybox", "--", "sh", "-c", "work"]);
    expect(result.status).toBe(3);
    expect(result.stderr).toBe("");
    const document = JSON.parse(result.stdout) as { outcome: string; job: { exitCode: number; stdout: string; stderr: string }; receipt: { id: string } };
    expect(document).toMatchObject({ outcome: "ran", job: { adapter: "docker", exitCode: 3, stdout: "program-out\n", stderr: "program-err\n" } });
    expect(document.receipt.id).toEqual(expect.any(String));
  });

  it("with --json a failure writes nothing to stdout and one JSON line to stderr", () => {
    const result = capsule(["--json", "deploy"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.stderr)).toMatchObject({ status: "action_required", reason: "unknown_command", message: 'Unknown command "deploy".' });
  });

  it("doctor checks this machine, so it is ready for docker in an empty directory", () => {
    const result = capsule(["doctor"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("ready for docker");
    expect(result.stdout).not.toMatch(/release audit|workspace/i);
  });

  it("a delete without a terminal needs --yes and does nothing until it gets it", () => {
    const args = ["neon", "branch-delete", "--adapter", "mock-neon", "--project", "p", "--branch-id", "br_1"];
    const refused = capsule(args);
    expect(refused.status).toBe(2);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain("Add --yes to confirm without a prompt.");
    const json = capsule([...args, "--json"]);
    expect(JSON.parse(json.stderr)).toMatchObject({ status: "action_required", reason: "action_required", userActionRequired: true });
    const confirmed = capsule([...args, "--yes"]);
    expect(confirmed.status).toBe(0);
    expect(JSON.parse(confirmed.stdout)).toMatchObject({ id: "br_1", status: "deleted" });
  });

  it("a value-taking option never swallows a following option as its value", () => {
    const image = capsule(["run", "--image", "--json", "--", "sh", "-c", "work"]);
    expect(image.status).toBe(2);
    expect(image.stdout).toBe("");
    expect(image.dockerCalls).toEqual([]);
    expect(JSON.parse(image.stderr)).toMatchObject({ reason: "missing_value", message: "--image needs a value <image>, but got the option --json." });

    const receipt = capsule(["run", "--receipt-file", "--json", "--image", "busybox", "--", "sh", "-c", "work"]);
    expect(receipt.status).toBe(2);
    expect(receipt.dockerCalls).toEqual([]);
    expect(existsSync(join(root, "--json"))).toBe(false);

    // The error format comes from the same parse as success output: an attached value is not --json.
    const attached = capsule(["run", "--image=--json", "--adapter", "nope", "--", "x"]);
    expect(attached.status).toBe(2);
    expect(attached.stderr).toMatch(/^Error: Unknown adapter/);
  });

  it("an unknown or command-only option with no command is a usage error, not help and exit 0", () => {
    const typo = capsule(["--jsn"]);
    expect(typo.status).toBe(2);
    expect(typo.stdout).toBe("");
    expect(typo.stderr).toContain("Unknown option --jsn.");
    expect(typo.stderr).toContain("Did you mean --json?");
    const stray = capsule(["--image", "busybox"]);
    expect(stray.status).toBe(2);
    expect(stray.stdout).toBe("");
    expect(capsule(["--json"]).status).toBe(0);
  });

  it("invalid input in a command's own arguments is a usage error with a usage reason", () => {
    const cases: Array<[string[], string]> = [
      [["preset", "explain", "nope"], "invalid_arguments"],
      [["compare", "providers", "--left", "docker", "--right", "nope"], "invalid_arguments"],
      [["adapter", "scaffold", "acme"], "missing_value"],
      [["examples", "run", "nope"], "invalid_arguments"],
      [["live-test", "plan", "--provider", "nope"], "invalid_arguments"]
    ];
    for (const [args, reason] of cases) {
      const result = capsule([...args, "--json"]);
      expect(result.status, args.join(" ")).toBe(2);
      expect(JSON.parse(result.stderr), args.join(" ")).toMatchObject({ status: "action_required", reason });
    }
  });

  it("a malformed capsule.config.json is invalid_config naming the file, not internal_error", () => {
    const dir = join(root, "bad-config");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "capsule.config.json"), "{bad", "utf8");
    const result = capsule(["capabilities", "--json"], {}, dir);
    expect(result.status).toBe(2);
    const error = JSON.parse(result.stderr) as { reason: string; message: string };
    expect(error.reason).toBe("invalid_config");
    expect(error.message).toMatch(/^capsule\.config\.json is not valid JSON: /);
  });

  it("--help wins over --version in either order", () => {
    for (const args of [
      ["--help", "--version"],
      ["--version", "--help"]
    ]) {
      const result = capsule(args);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Usage");
    }
  });

  it("the human receipt line says when the receipt was not saved", () => {
    const unsaved = capsule(["run", "--image", "busybox", "--", "sh", "-c", "work"]);
    expect(unsaved.stderr).toMatch(/receipt \S+ \(not saved; add --receipt-file to keep it\)/);
    const saved = capsule(["run", "--image", "busybox", "--receipt-file", "r.jsonl", "--", "sh", "-c", "work"]);
    expect(saved.stderr).toMatch(/receipt \S+ in r\.jsonl\n/);
  });

  it("help goes to stdout and exits 0; a group without an action shows its help", () => {
    for (const args of [["--help"], ["help", "run"], ["run", "-h"], ["receipt"]]) {
      const result = capsule(args);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Usage");
      expect(result.stderr).toBe("");
    }
  });

  it("no color when stderr is not a terminal or NO_COLOR is set; FORCE_COLOR turns it on", () => {
    expect(capsule(["deploy"]).stderr).not.toContain("\u001b[");
    expect(capsule(["deploy"], { FORCE_COLOR: "1" }).stderr).toContain("\u001b[31mError:\u001b[39m");
    expect(capsule(["deploy"], { FORCE_COLOR: "1", NO_COLOR: "1" }).stderr).not.toContain("\u001b[");
    expect(capsule(["deploy", "--no-color"], { FORCE_COLOR: "1" }).stderr).not.toContain("\u001b[");
  });
});

describe("failure classes", () => {
  it("maps SDK error codes to stable reasons and every reason to one exit code", async () => {
    const { PolicyViolationError, UnknownOutcomeError, ProviderRateLimitError } = await import("@capsule-sdk/core");
    const { CliError, toCliError, usageError } = await import("./contract.js");
    expect(toCliError(new PolicyViolationError("denied"))).toMatchObject({ reason: "policy_denied", exitCode: 1 });
    expect(toCliError(new UnknownOutcomeError("lost", { operation: "service.deploy" }))).toMatchObject({
      reason: "unknown_outcome",
      exitCode: 1,
      retryable: false,
      data: { operation: "service.deploy" }
    });
    expect(toCliError(new ProviderRateLimitError("slow down", { category: "rate-limit", retryable: true }))).toMatchObject({
      reason: "rate_limited",
      retryable: true
    });
    expect(toCliError(new TypeError("bug"))).toMatchObject({ reason: "internal_error", exitCode: 1 });
    expect(usageError("bad", "missing_value").exitCode).toBe(2);
    expect(new CliError("canceled", "Canceled.").exitCode).toBe(130);
  });
});

// The terminal branch of the only prompt, driven through readline in terminal mode on in-memory streams:
// the same key handling a real terminal gets, including Ctrl+C (\u0003) and Ctrl+D (\u0004).
describe("the confirmation prompt on a terminal", () => {
  const interactive = { json: false, interactive: true, color: false, debug: false };

  async function answer(keys: string | undefined): Promise<unknown> {
    const { confirm } = await import("./contract.js");
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    const pending = confirm(interactive, "Delete it?", undefined, ["capsule", "x"], { input, output, terminal: true });
    setImmediate(() => (keys === undefined ? input.end() : input.write(keys)));
    return pending.then(
      () => "confirmed",
      (error: unknown) => error
    );
  }

  it("y confirms; n, Enter, Ctrl+C, Ctrl+D and a closed stdin cancel with exit 130", async () => {
    expect(await answer("y\r")).toBe("confirmed");
    for (const keys of ["n\r", "\r", "\u0003", "\u0004", undefined]) {
      expect(await answer(keys), JSON.stringify(keys)).toMatchObject({ reason: "canceled", exitCode: 130 });
    }
  });
});
