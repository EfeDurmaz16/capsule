import { SQL } from "bun";

function databaseClient(env) {
  const options = { adapter: "postgres", max: 2, connectionTimeout: 5, idleTimeout: 10 };
  try {
    if (env.DATABASE_URL !== undefined) {
      if (["PGHOST", "PGDATABASE", "PGUSER", "PGPASSWORD"].some((key) => env[key] !== undefined)) return;
      const url = new URL(env.DATABASE_URL);
      if (!url.hostname || !["postgres:", "postgresql:"].includes(url.protocol)) return;
      return new SQL({ ...options, url: env.DATABASE_URL });
    }

    const { PGHOST: hostname, PGDATABASE: database, PGUSER: username, PGPASSWORD: password } = env;
    // A TCP hostname is required: Bun ignores TLS settings for Unix sockets.
    if (!hostname || !/^[a-z0-9.-]+$/i.test(hostname) || !database || !username || !password) return;
    return new SQL({ ...options, hostname, port: 5432, database, username, password, tls: { rejectUnauthorized: true } });
  } catch {
    // Connection parameters may contain credentials. Keep diagnostics out of output.
  }
}

const database = databaseClient(process.env);
const expectedBranchId = process.env.EXPECTED_NEON_BRANCH_ID;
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
        if (
          row?.ok === 1 &&
          typeof row.branch_id === "string" &&
          row.branch_id.length > 0 &&
          (expectedBranchId === undefined || row.branch_id === expectedBranchId)
        ) {
          return Response.json({ database: "ok", branchId: row.branch_id, revision }, { headers });
        }
      } catch {
        // Connection failures can include provider details. Expose only the probe outcome.
      }
    }
    return Response.json({ database: "unavailable" }, { status: 503, headers });
  }
});
