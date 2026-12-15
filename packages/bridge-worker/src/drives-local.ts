import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { driveStore, type DriveClaim, type WorkerDrives } from "./drives-state.js";

export interface LocalDriveMount {
  source: string;
  target: "/workspace";
  readOnly: boolean;
}

async function identity(path: string) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Invalid drive directory.");
  return `${stat.dev}:${stat.ino}`;
}

async function copyTree(source: string, destination: string) {
  await cp(source, destination, {
    recursive: true,
    filter: async (path) => {
      const stat = await lstat(path);
      if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1)) {
        throw new Error("Drive copies require directories and unlinked regular files.");
      }
      return true;
    }
  });
}

/** Only the per-drive source path may be mounted into a guest. The root is private controller state. */
export function localDrives({ root, owner }: { root: string; owner: string }): WorkerDrives<LocalDriveMount> {
  if (!root?.trim() || !owner?.trim()) throw new Error("Local drives require a private root and owner.");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new Error("Invalid drive root.");
  const base = realpathSync(root);

  async function owned(claim: DriveClaim) {
    const path = join(base, claim.id);
    if ((await identity(path)) !== claim.identity) throw new Error("Local drive identity changed.");
    return path;
  }

  return driveStore<LocalDriveMount>(join(base, "claims.sqlite"), ["local", base, owner], {
    async provision(id, source, submitted) {
      const path = join(base, id);
      await mkdir(path, { mode: 0o700 });
      try {
        if (source) await copyTree(await owned(source), path);
        const key = await identity(path);
        submitted();
        return key;
      } catch (error) {
        await rm(path, { recursive: true });
        throw error;
      }
    },
    async mount(claim, readOnly, run) {
      const path = await owned(claim);
      if (!readOnly) return run({ source: path, target: "/workspace", readOnly });
      const view = await mkdtemp(join(base, "view-"));
      try {
        await copyTree(path, view);
        return await run({ source: view, target: "/workspace", readOnly });
      } finally {
        await rm(view, { recursive: true });
      }
    },
    async destroy(claim) {
      await rm(await owned(claim), { recursive: true });
    }
  });
}
