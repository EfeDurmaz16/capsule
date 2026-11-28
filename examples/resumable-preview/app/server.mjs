import { SQL } from "bun";

function databaseClient(value) {
  try {
    const url = new URL(value);
    if (!url.hostname || !["postgres:", "postgresql:"].includes(url.protocol)) return;
    return new SQL({ url: value, adapter: "postgres", max: 2, connectionTimeout: 5, idleTimeout: 10 });
  } catch {
    // A malformed URL may contain credentials. Keep parser diagnostics out of output.
  }
}

const database = databaseClient(process.env.DATABASE_URL);
const revision = process.env.K_REVISION;

Bun.serve({
  port: Number(process.env.PORT ?? 8080),
  async fetch(request) {
    if (new URL(request.url).pathname !== "/healthz") return new Response(null, { status: 404 });
    if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
    const headers = { "Cache-Control": "no-store" };
    if (database && revision) {
      try {
        const [row] = await database`SELECT 1 AS ok, current_setting('neon.branch_id', true) AS branch_id`;
        if (row?.ok === 1 && typeof row.branch_id === "string" && row.branch_id.length > 0) {
          return Response.json({ database: "ok", branchId: row.branch_id, revision }, { headers });
        }
      } catch {
        // Connection failures can include provider details. Expose only the probe outcome.
      }
    }
    return Response.json({ database: "unavailable" }, { status: 503, headers });
  }
});
