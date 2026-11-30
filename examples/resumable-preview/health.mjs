import { readBoundedText } from "@capsule-sdk/core";
import { GoogleAuth } from "google-auth-library";

async function fetchIdToken(audience) {
  const auth = await new GoogleAuth().getIdTokenClient(audience);
  return auth.idTokenProvider.fetchIdToken(audience);
}

// Inputs come from the deployment control plane. The app must independently report
// the branch it queried and the revision that actually served this request.
export async function verifyPreviewHealth({ url, revision, branchId }, { getIdToken = fetchIdToken, fetch: request = fetch } = {}) {
  const uri = new URL(url);
  if (uri.protocol !== "https:" || !uri.hostname.endsWith(".run.app") || uri.port || uri.username || uri.password || uri.href !== uri.origin + "/")
    throw new Error("Invalid Cloud Run service URI.");
  const revisionName = typeof revision === "string" && revision.split("/").at(-1);
  if (!revisionName || typeof branchId !== "string" || !branchId) throw new Error("Missing expected preview branch or revision.");
  const token = await getIdToken(uri.origin);
  const response = await request(new URL("/healthz", uri), {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Cloud Run health check returned HTTP ${response.status}.`);
  }
  const { text, truncation } = await readBoundedText(response, 4096);
  if (truncation.truncated) throw new Error("Cloud Run health response exceeded 4 KiB.");
  let health;
  try {
    health = JSON.parse(text);
  } catch {
    throw new Error("Invalid Cloud Run health response.");
  }
  if (health?.database !== "ok" || health.branchId !== branchId || health.revision !== revisionName)
    throw new Error("Cloud Run health check did not confirm the preview branch and revision.");
  return { url: uri.origin, revision: health.revision, branchId: health.branchId };
}
