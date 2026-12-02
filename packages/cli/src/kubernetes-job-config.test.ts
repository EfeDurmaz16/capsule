import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { parse } from "./index.js";

const exec = promisify(execFile);
const source = fileURLToPath(new URL("./index.ts", import.meta.url));
const sourcePathMap = fileURLToPath(new URL("../../../tsconfig.typecheck.json", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx");
const packedCli = process.env.CAPSULE_TEST_CLI_BIN;

test("Kubernetes Job file mode rejects mixed inputs and invalid target selection", () => {
  const target = ["--adapter", "kubernetes", "--config-file", "job.json"];
  const run = ["job", "run", ...target];
  for (const [args, error] of [
    [[...run, "--image", "override:latest"], "cannot be combined with --image"],
    [[...run, "--name", "override"], "cannot be combined with --name"],
    [[...run, "--", "echo"], "cannot be combined with a command after --"],
    [[...run, "--context", ""], "--context must have a nonempty value"],
    [["job", "status", ...target], "--config-file requires job run"],
    [[...run, "--adapter", "docker"], "Select --adapter kubernetes"]
  ] as const) {
    expect(() => parse([...args])).toThrow(error);
  }
});

test("Kubernetes Job files produce one BatchV1 request or reject without touching the cluster", async () => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-cli-kube-job-"));
  const calls: { method?: string; path?: string; body: unknown }[] = [];
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += String(chunk);
    const body: unknown = text ? JSON.parse(text) : undefined;
    calls.push({ method: request.method, path: request.url, body });
    response.writeHead(201, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback address.");
    const kubeconfig = join(dir, "kubeconfig.json");
    const invoke = (args: string[]) =>
      exec(process.execPath, [...(packedCli ? [packedCli] : ["--import", tsx, source]), ...args], {
        cwd: dir,
        env: { PATH: process.env.PATH, TSX_TSCONFIG_PATH: sourcePathMap, KUBECONFIG: kubeconfig, CAPSULE_STATE_DIR: join(dir, "state") },
        timeout: 10_000
      });

    const project = join(dir, "capsule.config.json");
    await writeFile(project, "{invalid");
    const discovery = await invoke(["job", "schema", "--adapter", "kubernetes", "--json"]);
    expect(discovery.stderr).toBe("");
    expect(JSON.parse(discovery.stdout)).toMatchObject({
      additionalProperties: false,
      required: ["image"],
      properties: { command: { minItems: 1 }, timeoutMs: { minimum: 1, maximum: 9_223_372_036_000 } }
    });
    await rm(project);

    await writeFile(
      kubeconfig,
      JSON.stringify({
        apiVersion: "v1",
        kind: "Config",
        clusters: [
          { name: "fixture", cluster: { server: `http://127.0.0.1:${address.port}`, "insecure-skip-tls-verify": true } },
          { name: "decoy", cluster: { server: "http://127.0.0.1:1", "insecure-skip-tls-verify": true } }
        ],
        users: [{ name: "fixture", user: {} }],
        contexts: [
          { name: "fixture", context: { cluster: "fixture", user: "fixture", namespace: "unused-context-namespace" } },
          { name: "decoy", context: { cluster: "decoy", user: "fixture" } }
        ],
        "current-context": "decoy"
      })
    );
    const config = join(dir, "job.json");
    const target = ["--adapter", "kubernetes", "--kubeconfig", kubeconfig, "--context", "fixture", "--namespace", "preview", "--json"];
    const run = ["job", "run", "--config-file", config, ...target];
    await expect(invoke([...run, "--project-id", "foreign"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("cannot be combined with --project-id")
    });

    const image = "docker.io/library/node:22";
    await writeFile(config, JSON.stringify({ image, backoffLimit: 3 }));
    await expect(invoke(run)).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("invalid_config") });
    const policy = join(dir, "policy.json");
    await writeFile(config, JSON.stringify({ image }));
    await writeFile(policy, JSON.stringify({ limits: { timeoutMs: 9_223_372_036_001 } }));
    await expect(invoke([...run, "--policy-file", policy])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Kubernetes Job deadline exceeds")
    });
    expect(calls).toEqual([]);

    const name = "profile-job";
    const command = ["node", "$(HOSTNAME)", "$$(HOSTNAME)", "", "two words"];
    await writeFile(config, JSON.stringify({ name, image, command, timeoutMs: 1501 }));
    const submitted = JSON.parse((await invoke(run)).stdout);
    expect(submitted).toMatchObject({ id: name, provider: "kubernetes", status: "running" });
    expect(submitted).not.toHaveProperty("result");
    const labels = { "app.kubernetes.io/name": name, "app.kubernetes.io/managed-by": "capsule" };
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/apis/batch/v1/namespaces/preview/jobs",
        body: {
          apiVersion: "batch/v1",
          kind: "Job",
          metadata: { name, labels },
          spec: {
            activeDeadlineSeconds: 2,
            backoffLimit: 0,
            template: {
              metadata: { labels },
              spec: { containers: [{ name: "main", image, command: ["node"], args: command.slice(1), env: [] }], restartPolicy: "Never" }
            }
          }
        }
      }
    ]);

    await writeFile(config, JSON.stringify({ image }));
    const generated = JSON.parse((await invoke(run)).stdout);
    expect(generated.id).toMatch(/^capsule-job-/);
    const { body } = calls[1] as { body: { metadata: { name: string }; spec: { template: { spec: { containers: object[] } } } } };
    expect(body.metadata.name).toBe(generated.id);
    expect(body.spec).not.toHaveProperty("activeDeadlineSeconds");
    expect(body.spec.template.spec.containers).toEqual([{ name: "main", image, env: [] }]);

    await writeFile(config, JSON.stringify({ name: "policy-job", image, timeoutMs: 4001 }));
    await writeFile(policy, JSON.stringify({ limits: { timeoutMs: 1501 } }));
    await invoke([...run, "--policy-file", policy]);
    expect(calls[2]).toMatchObject({ method: "POST", body: { spec: { activeDeadlineSeconds: 2 } } });

    const legacy = JSON.parse((await invoke(["job", ...target, "--name", "legacy", "--image", image, "--", "node", "-e", "1"])).stdout);
    expect(legacy).toMatchObject({ id: "legacy", status: "running" });
    expect(calls[3]).toMatchObject({ method: "POST", body: { spec: { template: { spec: { containers: [{ command: ["node"], args: ["-e", "1"] }] } } } } });
  } finally {
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 25_000);
