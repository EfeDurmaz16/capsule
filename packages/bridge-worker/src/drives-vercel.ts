import { Drive, DriveAPIError, type SandboxMounts } from "@vercel/sandbox";
import { driveStore, type DriveClaim, type WorkerDrives } from "./drives-state.js";
import { vercelConnector, type VercelDriverOptions } from "./vercel.js";

export type VercelDriveOptions = VercelDriverOptions & { owner: string; region: string; statePath: string };
export interface VercelDriveMount {
  region: string;
  failoverRegions: [];
  mounts: SandboxMounts;
}

/** Bind a controller journal to exactly one Vercel team, project, owner and region. */
export function vercelDrives(options: VercelDriveOptions): WorkerDrives<VercelDriveMount> {
  const {
    binding: { account, project },
    owner,
    region,
    statePath
  } = options;
  if (!/^[a-z]{3}[0-9]+$/.test(region)) throw new Error("Invalid drive region.");
  const transport = options.fetch ?? globalThis.fetch;
  const scoped = { ...options, binding: { account, project } };
  const connect = vercelConnector(scoped);

  async function connection(submitted?: () => void) {
    // The parent GET and the fork POST share a handle. The second bearer may
    // fail to renew. Mark submission only after the connector cleared dispatch.
    const open = submitted
      ? vercelConnector({
          ...scoped,
          fetch(input, init) {
            if (init?.method === "POST") submitted();
            return transport(input, init);
          }
        })
      : connect;
    const auth = await open();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      try {
        const response = await auth.fetch(input, init);
        // Drive.projectId in SDK 4.1 uses the credentials. Inspect the actual
        // response scope before trusting a claim, including on getOrCreate.
        if (response.ok) {
          const raw: { drive?: { projectId?: unknown } } = await response.clone().json();
          if (raw.drive?.projectId !== project) throw new Error("Project changed.");
        }
        if (init?.method !== "GET" && (response.status === 429 || response.status >= 500)) throw new Error("Uncertain mutation.");
        return response;
      } catch {
        // The SDK retries transport failures. Never replay an ambiguous mutation.
        throw new DOMException("Vercel drive request failed or scope changed.", "AbortError");
      }
    };
    return { ...auth, fetch };
  }

  async function find(name: string, submitted?: () => void) {
    try {
      return await Drive.get({ ...(await connection(submitted)), name });
    } catch (error) {
      if (error instanceof DriveAPIError && error.response.status === 404) return;
      throw new Error("Cannot verify Vercel drive ownership.");
    }
  }

  function verify(drive: Drive, name: string) {
    if (drive.name !== name || drive.region !== region || drive.projectId !== project || !/^[A-Za-z0-9_-]+$/.test(drive.driveId)) {
      throw new Error("Vercel drive scope changed.");
    }
  }

  async function owned(claim: DriveClaim, submitted?: () => void) {
    const drive = await find(claim.id, submitted);
    if (!drive) return;
    verify(drive, claim.id);
    if (drive.driveId !== claim.identity) throw new Error("Vercel drive identity changed.");
    if (drive.currentSessionId || drive.currentSandboxName) throw new Error("Vercel drive busy.");
    return drive;
  }

  return driveStore<VercelDriveMount>(statePath, ["vercel", account, project, region, owner], {
    async provision(id, source, submitted) {
      if (await find(id)) throw new Error("Refusing to adopt an existing Vercel drive.");
      const parent = source && (await owned(source, submitted));
      if (source && !parent) throw new Error("Vercel drive missing.");
      const drive = parent ? await parent.fork({ name: id }) : await Drive.getOrCreate({ ...(await connection(submitted)), name: id, region });
      verify(drive, id);
      if (drive.parentDriveId !== parent?.driveId || drive.driveId === parent?.driveId) throw new Error("Invalid Vercel drive lineage.");
      return drive.driveId;
    },
    async mount(claim, readOnly, run) {
      const drive = await owned(claim);
      if (!drive) throw new Error("Vercel drive missing.");
      const mount = readOnly ? drive.snapshot() : { drive: drive.name, mode: "read-write" as const };
      return run({ region, failoverRegions: [], mounts: { "/workspace": mount } });
    },
    async destroy(claim) {
      const drive = await owned(claim);
      if (!drive) return;
      try {
        await drive.delete();
      } catch {
        throw new Error("Vercel drive deletion unconfirmed. Retry to reconcile.");
      }
    }
  });
}
