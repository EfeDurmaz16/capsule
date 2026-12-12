import { readFile } from "node:fs/promises";
import { get } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { runDocker, type DockerCommandResult } from "@capsule-sdk/docker";

// Keep the CLI in charge of custom transports and authorization headers.
async function needsCli() {
  if (process.platform === "win32" || ["HOST", "TLS", "TLS_VERIFY", "CERT_PATH", "API_VERSION", "CUSTOM_HEADERS"].some((key) => process.env["DOCKER_" + key]))
    return true;
  try {
    const config: unknown = JSON.parse(await readFile(join(process.env.DOCKER_CONFIG || join(homedir(), ".docker"), "config.json"), "utf8"));
    return !config || typeof config !== "object" || Object.keys(config).some((k) => k.toLowerCase() === "httpheaders");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

// Resolve the current endpoint for each scope check. Never reuse an ID,
// socket path or connection across the two sides of an observation.
export async function engineIdentity(timeoutMs = 5000): Promise<DockerCommandResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  const options = { signal, timeoutMs };
  const cli = () => runDocker(["info", "--format", "{{.ID}}"], options);
  if (await needsCli()) return cli();
  const context = await runDocker(["context", "inspect", "--format", '{{if not .TLSMaterial}}{{(index .Endpoints "docker").Host}}{{end}}'], options);
  if (context.exitCode !== 0 || context.timedOut) throw new Error("Cannot resolve Docker context.");
  const endpoint = context.stdout.replace(/\n$/, "");
  if (!/^unix:\/\/\/[^\s\0?#%]+$/.test(endpoint) || Buffer.byteLength(endpoint) > 110) return cli();
  const stdout = await readEngineId(endpoint.slice(7), signal);
  return stdout === undefined ? cli() : { stdout, stderr: "", exitCode: 0 };
}

function readEngineId(socketPath: string, signal: AbortSignal): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error("Docker did not confirm Engine identity."));
    const req = get({ socketPath, path: "/v1.44/info", agent: false, signal }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("error", fail);
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          res.destroy();
          fail();
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          const data: unknown = JSON.parse(Buffer.concat(chunks).toString());
          if (res.complete && data && typeof data === "object") {
            if (res.statusCode === 200 && Object.hasOwn(data, "ID") && "ID" in data && typeof data.ID === "string" && /^[A-Za-z0-9:-]+$/.test(data.ID))
              return resolve(data.ID);
            // Let the CLI negotiate versions outside this API window.
            if (res.statusCode === 400 && "message" in data && typeof data.message === "string" && /^client version 1\.44 is too (old|new)/i.test(data.message))
              return resolve(undefined);
          }
        } catch {
          /* Do not propagate engine metadata or response bodies. */
        }
        fail();
      });
    });
    req.on("error", fail);
  });
}
