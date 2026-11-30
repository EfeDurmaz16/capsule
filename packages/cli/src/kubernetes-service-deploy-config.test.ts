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

test("Kubernetes Service file mode rejects explicitly blank targets", () => {
  const args = ["service", "deploy", "--adapter", "kubernetes", "--config-file", "service.json"];
  for (const flag of ["--context", "--kubeconfig", "--namespace"]) {
    expect(() => parse([...args, flag, ""])).toThrow(`${flag} must have a nonempty value`);
  }
});

test("a clean CLI consumer sends both Kubernetes manifests with one visibility for every TCP port", async () => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-cli-k8s-profile-"));
  const requests: { method?: string; path?: string; body: unknown }[] = [];
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += String(chunk);
    const body: unknown = text ? JSON.parse(text) : undefined;
    requests.push({ method: request.method, path: request.url, body });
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
        env: { PATH: process.env.PATH, TSX_TSCONFIG_PATH: sourcePathMap, KUBECONFIG: kubeconfig },
        timeout: 10_000
      });

    const schema = await invoke(["service", "schema", "--adapter", "kubernetes", "--json"]);
    expect(schema.stderr).toBe("");
    expect(JSON.parse(schema.stdout)).toMatchObject({
      additionalProperties: false,
      required: ["name", "image", "visibility", "ports"],
      properties: { visibility: { enum: ["internal", "external"] }, ports: { minItems: 1, uniqueItems: true } }
    });

    await writeFile(
      kubeconfig,
      JSON.stringify({
        apiVersion: "v1",
        kind: "Config",
        clusters: [
          { name: "decoy", cluster: { server: "http://127.0.0.1:1", "insecure-skip-tls-verify": true } },
          { name: "fixture", cluster: { server: `http://127.0.0.1:${address.port}`, "insecure-skip-tls-verify": true } }
        ],
        users: [{ name: "fixture", user: {} }],
        contexts: [
          { name: "decoy", context: { cluster: "decoy", user: "fixture" } },
          { name: "fixture", context: { cluster: "fixture", user: "fixture", namespace: "unused-context-namespace" } }
        ],
        "current-context": "decoy"
      })
    );
    const file = join(dir, "service.json");
    const deploy = [
      "service",
      "deploy",
      "--adapter",
      "kubernetes",
      "--config-file",
      file,
      "--context",
      "fixture",
      "--namespace",
      "preview",
      "--kubeconfig",
      kubeconfig,
      "--json"
    ];
    await expect(invoke([...deploy, "--project-id", "unsupported"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--project-id is not used by kubernetes")
    });
    await expect(invoke([...deploy, "--context", ""])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--context must have a nonempty value")
    });
    const image = "docker.io/library/nginx:1.28";
    const config = { name: "api", image, visibility: "internal", ports: [8080, 9090] };
    for (const invalid of [
      {
        ports: [
          { port: 8080, visibility: "external" },
          { port: 9090, visibility: "internal" }
        ]
      },
      { ports: [8080, 8080] }
    ]) {
      await writeFile(file, JSON.stringify({ ...config, ...invalid }));
      await expect(invoke(deploy)).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("invalid_config") });
    }
    expect(requests).toEqual([]);

    for (const [visibility, type] of [
      ["internal", "ClusterIP"],
      ["external", "LoadBalancer"]
    ] as const) {
      const name = `api-${visibility}`;
      await writeFile(file, JSON.stringify({ ...config, visibility, name }));
      const result = JSON.parse((await invoke(deploy)).stdout);
      expect(result).toMatchObject({ id: name, provider: "kubernetes", status: "deploying" });
      expect(requests.splice(0)).toMatchObject([
        {
          method: "POST",
          path: "/apis/apps/v1/namespaces/preview/deployments",
          body: {
            apiVersion: "apps/v1",
            kind: "Deployment",
            metadata: { name, namespace: "preview" },
            spec: {
              replicas: 1,
              template: {
                spec: {
                  containers: [
                    {
                      image,
                      ports: [
                        { containerPort: 8080, protocol: "TCP" },
                        { containerPort: 9090, protocol: "TCP" }
                      ]
                    }
                  ]
                }
              }
            }
          }
        },
        {
          method: "POST",
          path: "/api/v1/namespaces/preview/services",
          body: {
            apiVersion: "v1",
            kind: "Service",
            metadata: { name, namespace: "preview" },
            spec: {
              type,
              ports: [
                { name: "tcp-8080", port: 8080, targetPort: 8080, protocol: "TCP" },
                { name: "tcp-9090", port: 9090, targetPort: 9090, protocol: "TCP" }
              ]
            }
          }
        }
      ]);
    }
  } finally {
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
