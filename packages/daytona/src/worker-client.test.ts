import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { localDaytonaWorkerClient } from "./worker-client.js";

const target = "eu";
const spec = { target, snapshot: "worker-v1", name: "demo", labels: { "fabric.lease": "lease-a" } };
const record = { ...spec, id: "sandbox-1", state: "started", toolboxProxyUrl: "http://127.0.0.1/toolbox" };
const shutdown: (() => Promise<void>)[] = [];

async function fixture(handle: RequestListener) {
  const server = createServer(handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  shutdown.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an HTTP listener.");
  const origin = "http://127.0.0.1:" + address.port;
  return localDaytonaWorkerClient({ origin, target });
}

afterEach(async () => {
  await Promise.all(shutdown.splice(0).map((close) => close()));
});

describe("local Daytona worker client", () => {
  it("uses the SDK for snapshot create and cursor listing, then observes deletion by ID", async () => {
    const calls: string[] = [];
    const keys: (string | undefined)[] = [];
    const filters: (string | null)[] = [];
    let payload: unknown;
    let deleted = false;
    const client = await fixture(async (req, res) => {
      const url = new URL(req.url!, "http://127.0.0.1");
      calls.push(req.method + " " + url.pathname);
      keys.push(req.headers.authorization);
      res.setHeader("content-type", "application/json");
      if (req.method === "POST") {
        let data = "";
        for await (const chunk of req) data += chunk;
        payload = JSON.parse(data);
      } else if (url.pathname === "/api/sandbox") {
        filters.push(url.searchParams.get("labels"));
        const second = url.searchParams.get("cursor") === "page-2";
        return res.end(JSON.stringify(second ? { items: [record] } : { items: [], nextCursor: "page-2" }));
      } else if (req.method === "DELETE") {
        deleted = true;
        return res.writeHead(204).end();
      } else if (deleted) {
        return res.writeHead(404).end(JSON.stringify({ message: "Sandbox not found" }));
      }
      res.end(JSON.stringify(record));
    });
    const created = await client.create(spec);
    expect(payload).toMatchObject({ ...spec, public: false });
    expect(created.id).toBe(record.id);
    expect(await client.list(spec.labels)).toEqual([created]);
    expect(filters).toEqual(Array(2).fill(JSON.stringify(spec.labels)));
    expect(await client.get(created.id)).toEqual(created);
    await client.delete(created.id);
    expect(await client.get(created.id)).toBeNull();
    expect(calls).toEqual([
      "POST /api/sandbox",
      "GET /api/sandbox",
      "GET /api/sandbox",
      "GET /api/sandbox/sandbox-1",
      "DELETE /api/sandbox/sandbox-1",
      "GET /api/sandbox/sandbox-1"
    ]);
    expect(new Set(keys)).toEqual(new Set(["Bearer local-emulator-key"]));
  });

  it("does not treat an unexpected 404, a different ID or an unavailable service as absence", async () => {
    const client = await fixture((req, res) => {
      if (req.url?.endsWith("/bad")) return res.writeHead(404).end('{"message":"unknown route"}');
      if (req.url?.endsWith("/other")) return res.end(JSON.stringify(record));
      res.writeHead(503).end();
    });
    await expect(client.get("bad")).rejects.toThrow("404");
    await expect(client.get("other")).rejects.toThrow("Invalid Daytona worker");
    await expect(client.get(record.id)).rejects.toThrow("503");
    await expect(client.delete(record.id)).rejects.toThrow("503");
  });

  it("rejects redirects for SDK and direct requests, malformed IDs, and target changes", async () => {
    let redirects = 0;
    const client = await fixture((req, res) => {
      if (req.url === "/redirected") {
        redirects++;
        return res.writeHead(404).end();
      }
      res.writeHead(307, { location: "/redirected" }).end();
    });
    await expect(client.create(spec)).rejects.toThrow();
    await expect(client.list(spec.labels)).rejects.toThrow();
    await expect(client.get(record.id)).rejects.toThrow();
    await expect(client.delete(record.id)).rejects.toThrow();
    await expect(client.get("..")).rejects.toThrow("sandbox ID");
    await expect(client.create({ ...spec, target: "us" })).rejects.toThrow("target changed");
    expect(redirects).toBe(0);
  });

  it("rejects non-local or ambiguous endpoints before setup", () => {
    for (const origin of [
      "https://example.com",
      "http://localhost:3000",
      "http://127.0.0.1:3000/api",
      "http://127.0.0.1:3000@evil.example",
      "http://127.0.0.1:0"
    ]) {
      expect(() => localDaytonaWorkerClient({ origin, target })).toThrow();
    }
  });
});
