import { ProviderAuthError } from "@capsule-sdk/core";
import { FlyClient } from "./fly-client.js";

export interface FlyMachineReadiness {
  app: string;
  machineId: string;
  observedAt: string;
  state: "ready" | "expired" | "denied" | "unknown";
}

/** Checks read access to one machine. A ready observation grants no write capability. */
export async function probeFlyMachine(client: FlyClient, app: string, machineId: string, credentialExpiresAt?: Date): Promise<FlyMachineReadiness> {
  const observation = (state: FlyMachineReadiness["state"]): FlyMachineReadiness => ({
    app,
    machineId,
    observedAt: new Date().toISOString(),
    state
  });
  if (![app, machineId].every((value) => value.length > 0 && value !== "." && value !== "..")) return observation("unknown");
  if (credentialExpiresAt && !Number.isFinite(credentialExpiresAt.getTime())) return observation("unknown");
  if (credentialExpiresAt && credentialExpiresAt.getTime() <= Date.now()) return observation("expired");
  try {
    const machine = await client.request<{ id?: unknown }>({
      path: `/v1/apps/${encodeURIComponent(app)}/machines/${encodeURIComponent(machineId)}`
    });
    if (credentialExpiresAt && credentialExpiresAt.getTime() <= Date.now()) return observation("expired");
    return observation(machine?.id === machineId ? "ready" : "unknown");
  } catch (error) {
    return observation(error instanceof ProviderAuthError ? "denied" : "unknown");
  }
}
