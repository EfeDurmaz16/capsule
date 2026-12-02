// Run from an external npm consumer with the packed CLI and its dependencies installed.
// The macOS sandbox applies to every descendant, including native provider clients.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const representativeRoutes = {
  "azure-container-apps": /^GET \/subscriptions\/.+\/providers\/Microsoft\.App\/containerApps\//i,
  "cloud-run": /^GET \/v2\/projects\/.+\/locations\/.+\/services\//,
  cloudflare: /^PUT \/client\/v4\/accounts\/.+\/workers\/scripts\//,
  daytona: /^POST \/api\/sandbox$/,
  docker: /^POST (?:\/v1\.\d+)?\/containers\/create$/,
  e2b: /^POST (?:\/v2)?\/sandboxes$/,
  ec2: /^POST \/$/,
  ecs: /^POST \/$/,
  fly: /^POST \/v1\/apps\/.+\/machines$/,
  gce: /^GET \/compute\/v1\/projects\/.+\/zones\/.+\/instances\//,
  kubernetes: /^GET \/api\/v1\/namespaces\/.+\/services\//,
  lambda: /^POST \/2015-03-31\/functions\/.+\/invocations$/,
  modal: /^POST \/modal\.client\.ModalClient\/SandboxCreate$/,
  neon: /^POST \/api\/v2\/projects\/.+\/branches$/,
  vercel: /^POST \/v13\/deployments$/
};
function parseArguments(args) {
  const flags = args.filter((arg) => arg.startsWith("--"));
  const paths = args.filter((arg) => !arg.startsWith("--"));
  assert.ok(
    flags.every((flag) => ["--json", "--under-network-guard"].includes(flag)) && paths.length <= 1,
    "Usage: node scripts/provider-http-pack-smoke.mjs [npm-consumer-dir] [--json]"
  );
  return {
    consumer: resolve(paths[0] ?? "."),
    json: flags.includes("--json"),
    guarded: flags.includes("--under-network-guard")
  };
}

const { consumer, json, guarded } = parseArguments(process.argv.slice(2));

function installedPath(...parts) {
  const modules = realpathSync(join(consumer, "node_modules"));
  const path = realpathSync(join(modules, ...parts));
  const rel = relative(modules, path);
  assert.ok(!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep), "Capsule package resolves outside the consumer install");
  return path;
}

function installedManifest(packageName) {
  const manifest = JSON.parse(readFileSync(installedPath("@capsule-sdk", packageName, "package.json"), "utf8"));
  assert.equal(manifest.name, `@capsule-sdk/${packageName}`);
  return manifest;
}

function writeReport(installation, providers) {
  if (!json) return;
  console.log(
    JSON.stringify({
      schemaVersion: 1,
      installation,
      platform: process.platform,
      nodeVersion: process.versions.node,
      isolation: process.platform === "darwin" ? "macos-loopback-sandbox" : "external-network-guard-probed",
      providers
    })
  );
}
const home = mkdtempSync(join(tmpdir(), "capsule-emulate-consumer-"));
const profile = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))';

function run(args) {
  const result = spawnSync(process.execPath, args, {
    cwd: consumer,
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: home },
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    timeout: 90_000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || `Unexpected exit ${result.status} (${result.signal})`);
  return result.stdout;
}

function emulatorReport(cli, ...args) {
  return JSON.parse(run([cli, "emulate", ...args, "--json"]));
}

try {
  if (process.platform === "darwin" && !guarded) {
    const result = spawnSync(
      "/usr/bin/sandbox-exec",
      ["-p", profile, process.execPath, process.argv[1], consumer, "--under-network-guard", ...(json ? ["--json"] : [])],
      {
        stdio: "inherit",
        cwd: consumer,
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: home }
      }
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, "Loopback-only consumer run failed");
  } else {
    // On Linux invoke inside a container with --network none, or a namespace with only lo.
    // TEST-NET-1 is reserved for documentation. A timeout is not proof of isolation.
    run([
      "--input-type=module",
      "-e",
      `
      import assert from "node:assert/strict";
      import { connect } from "node:net";
      const socket = connect({ host: "192.0.2.1", port: 443 });
      socket.setTimeout(1000, () => socket.destroy(new Error("Network guard timed out")));
      socket.on("connect", () => { throw new Error("External route is available"); });
      socket.on("error", error => assert.ok(["EPERM", "EACCES", "ENETUNREACH"].includes(error.code), String(error)));
    `
    ]);
    const cliManifest = installedManifest("cli");
    const coreManifest = installedManifest("core");
    const cliBin = typeof cliManifest.bin === "string" ? cliManifest.bin : cliManifest.bin?.capsule;
    const cli = installedPath("@capsule-sdk", "cli", cliBin);
    assert.equal(installedPath(".bin", "capsule"), cli, "npm bin does not resolve to the installed Capsule CLI");
    const { verifyReceipt } = await import(pathToFileURL(installedPath("@capsule-sdk", "core", coreManifest.main)));
    const catalog = emulatorReport(cli, "list").providers;
    const providers = [];
    assert.deepEqual(
      catalog.map((entry) => entry.provider),
      Object.keys(representativeRoutes)
    );
    for (const { provider, evidence, operations, providerHttpOperations } of catalog) {
      assert.equal(evidence["provider-http"], "available");
      const model = emulatorReport(cli, "run", "--provider", provider);
      assert.equal(model.evidence, "model");
      assert.deepEqual(model.operations, operations);
      assert.equal(model.requests, undefined);
      assert.ok(["model-destroyed", "no-retained-model-state"].includes(model.cleanup));
      const http = emulatorReport(cli, "run", "--provider", provider, "--mode", "provider-http");
      assert.equal(http.provider, provider);
      assert.equal(http.evidence, "provider-http");
      assert.ok(providerHttpOperations.length > 0);
      assert.deepEqual(http.operations, providerHttpOperations);
      assert.ok(http.requests.length > 0);
      for (const { method, path } of http.requests) {
        assert.match(method, /^[A-Z]+$/);
        assert.match(path, /^\/(?!\/)/);
      }
      const observed = http.requests.map(({ method, path }) => `${method} ${path}`);
      assert.ok(
        observed.some((route) => representativeRoutes[provider].test(route)),
        `${provider}: unexpected routes ${observed.join(", ")}`
      );
      assert.ok(["emulator-destroyed", "no-retained-emulator-state"].includes(http.cleanup));
      assert.deepEqual(
        http.receipts.map((receipt) => receipt.capabilityPath),
        providerHttpOperations
      );
      const adapterPackage = provider === "azure-container-apps" ? "azure" : provider;
      const manifest = installedManifest(adapterPackage);
      for (const receipt of http.receipts) {
        if (receipt.metadata.adapterVersion !== undefined) {
          assert.equal(receipt.metadata.adapterVersion, manifest.version, provider + ": receipt must identify the installed adapter version");
        }
        assert.equal(receipt.metadata.providerEvidence, "provider-http");
        assert.equal(receipt.supportLevel, "emulated");
        assert.ok(verifyReceipt(receipt).valid);
      }
      providers.push({
        provider,
        adapter: { name: manifest.name, version: manifest.version },
        evidence: {
          model: { operations: model.operations, cleanup: model.cleanup },
          "provider-http": {
            operations: http.operations,
            cleanup: http.cleanup,
            requestCount: http.requests.length,
            verifiedReceiptCount: http.receipts.length
          },
          live: "not-run"
        }
      });
      if (!json) console.log(`${provider}: ${http.requests.length} local requests, ${http.receipts.length} verified receipts`);
    }
    writeReport(
      {
        cli: { name: cliManifest.name, version: cliManifest.version, binSha256: createHash("sha256").update(readFileSync(cli)).digest("hex") },
        core: { name: coreManifest.name, version: coreManifest.version }
      },
      providers
    );
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
