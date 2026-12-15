import { existsSync, linkSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sandbox } from "@vercel/sandbox";
import { afterEach, describe, expect, it } from "vitest";
import { localDrives, vercelDrives } from "./drives.js";

const roots: string[] = [];
function directory() {
  const root = mkdtempSync(join(tmpdir(), "capsule-drives-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("local drives", () => {
  it("isolates writes, retires read-only copies on failure and rejects concurrent writers across controllers", async () => {
    const options = { root: directory(), owner: "alice" };
    const drives = localDrives(options);
    const id = await drives.create("base");
    const reopened = localDrives(options);
    expect(await reopened.create("base")).toBe(id);
    await drives.withMount(id, async ({ source, readOnly, target }) => {
      expect(readOnly).toBe(false);
      expect(target).toBe("/workspace");
      writeFileSync(join(source, "index"), "base");
      await expect(reopened.withMount(id, async () => {})).rejects.toThrow("busy");
      await expect(reopened.destroy(id)).rejects.toThrow("busy");
      await expect(reopened.fork(id, "child")).rejects.toThrow("busy");
    });
    const child = await reopened.fork(id, "child");
    expect(await drives.fork(id, "child")).toBe(child);
    await expect(drives.create("child")).rejects.toThrow("already used");
    await drives.withMount(child, async ({ source }) => {
      expect(readFileSync(join(source, "index"), "utf8")).toBe("base");
      writeFileSync(join(source, "index"), "child");
    });
    let view = "";
    await expect(
      drives.withSnapshot(id, async ({ source, readOnly }) => {
        view = source;
        expect(readOnly).toBe(true);
        expect(readFileSync(join(source, "index"), "utf8")).toBe("base");
        await reopened.withSnapshot(id, async (other) => expect(other.source).not.toBe(view));
        await expect(drives.withMount(id, async () => {})).rejects.toThrow("busy");
        throw new Error("guest failed");
      })
    ).rejects.toThrow("guest failed");
    expect(existsSync(view)).toBe(false);
    await expect(localDrives({ ...options, owner: "bob" }).destroy(id)).rejects.toThrow("ownership");
    await expect(drives.destroy("../other")).rejects.toThrow("ownership");
    await drives.destroy(id);
    await drives.destroy(id);
    await expect(drives.create("base")).rejects.toThrow("already used");
    await reopened.withSnapshot(child, async ({ source }) => expect(readFileSync(join(source, "index"), "utf8")).toBe("child"));
    await drives.destroy(child);
  });

  it("replays a confirmed fork after its parent becomes busy or is retired, only for the original scope and source", async () => {
    const options = { root: directory(), owner: "alice" };
    const drives = localDrives(options);
    const parent = await drives.create("base");
    const child = await drives.fork(parent, "fork-key");
    const reopened = localDrives(options);
    await drives.withMount(parent, async () => {
      expect(await reopened.fork(parent, "fork-key")).toBe(child);
      await expect(reopened.fork(parent, "new-key")).rejects.toThrow("busy");
    });
    await drives.destroy(parent);
    expect(await reopened.fork(parent, "fork-key")).toBe(child);
    await expect(reopened.fork(parent, "new-key")).rejects.toThrow("destroyed");
    await expect(reopened.fork(child, "fork-key")).rejects.toThrow("already used");
    await expect(localDrives({ ...options, owner: "bob" }).fork(parent, "fork-key")).rejects.toThrow("ownership");
    await drives.destroy(child);
    await expect(reopened.fork(parent, "fork-key")).rejects.toThrow("already used");
  });

  it("rejects symlinks, hardlinks and swapped source directories", async () => {
    const root = directory();
    const drives = localDrives({ root, owner: "alice" });
    const id = await drives.create("base");
    const secret = join(root, "outside");
    writeFileSync(secret, "keep");
    const path = await drives.withMount(id, async ({ source }) => source);
    for (const link of [symlinkSync, linkSync]) {
      link(secret, join(path, "bad"));
      await expect(drives.fork(id, "child")).rejects.toThrow("regular files");
      await expect(drives.withSnapshot(id, async () => {})).rejects.toThrow("regular files");
      rmSync(join(path, "bad"));
    }
    renameSync(path, path + ".old");
    symlinkSync(root, path);
    await expect(drives.destroy(id)).rejects.toThrow("directory");
    expect(readFileSync(secret, "utf8")).toBe("keep");
  });
});

function fixture() {
  const statePath = join(directory(), "journal.sqlite");
  const calls: string[] = [];
  const records = new Map<string, { name: string; id: string; parentDriveId?: string; region: string; projectId: string; currentSessionId?: string }>();
  let failure = "";
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    expect(url.origin).toBe("https://api.vercel.com");
    expect(url.searchParams.get("teamId")).toBe("team_x");
    expect(request.redirect).toBe("error");
    expect(request.headers.get("authorization")).toBe("Bearer fake-secret");
    const [, version, resource, name, fork] = url.pathname.split("/");
    expect([version, resource]).toEqual(["v1", "drives"]);
    calls.push(request.method);
    if (request.method !== "POST" || fork) expect(url.searchParams.get("projectId")).toBe("prj_x");
    let record = records.get(name);
    if (request.method === "POST") {
      const data = await request.json();
      if (!fork) expect(data).toEqual({ projectId: "prj_x", region: "iad1" });
      else expect(fork).toBe("fork");
      record = { name: data.name ?? name, id: "drv_" + records.size, parentDriveId: record?.id, region: "iad1", projectId: "prj_x" };
      records.set(record.name, record);
      if (failure === "lost") throw new Error("fake-secret");
    } else if (request.method === "DELETE") {
      record = [...records.values()].find((drive) => drive.id === name);
      if (record) records.delete(record.name);
      if (failure === "delete") throw new Error("fake-secret");
    } else if (failure === "collision") {
      record = { name, id: "existing", region: "iad1", projectId: "prj_x" };
    }
    if (!record) return Response.json({ error: { code: "not_found" } }, { status: 404 });
    return Response.json({ drive: { ...record, createdAt: 100, updatedAt: 100, maxSizeBytes: 1024 } });
  };
  const options = { binding: { account: "team_x", project: "prj_x" }, token: "fake-secret", statePath, owner: "alice", region: "iad1", fetch };
  return {
    drives: vercelDrives(options),
    options,
    calls,
    records,
    fail(value: string) {
      failure = value;
    }
  };
}

describe("Vercel SDK drive transport", () => {
  it("can retry a fork when renewal failed before dispatch, but never after a lost reply", async () => {
    const { options, calls, fail } = fixture();
    let rejectFork = true;
    const drives = vercelDrives({
      ...options,
      token: undefined,
      credentialProvider: {
        async get() {
          // Base GET/POST, child GET, parent GET, then renewal for the fork.
          if (rejectFork && calls.length === 4) throw new Error("issuer offline");
          return "fake-secret";
        }
      }
    });
    const parent = await drives.create("base");
    await expect(drives.fork(parent, "child")).rejects.toThrow("Vercel drive request failed");
    expect(calls).toEqual(["GET", "POST", "GET", "GET"]);
    rejectFork = false;
    const child = await drives.fork(parent, "child");
    expect(await drives.fork(parent, "child")).toBe(child);
    expect(calls.slice(4)).toEqual(["GET", "GET", "POST"]);
    fail("lost");
    await expect(drives.fork(parent, "other")).rejects.toThrow("unresolved");
    await expect(drives.fork(parent, "other")).rejects.toThrow("unresolved");
    expect(calls.slice(7)).toEqual(["GET", "GET", "POST"]);
  });

  it("returns same-region sandbox options without credentials and deletes only the claimed immutable ID", async () => {
    const { drives, calls, records, options } = fixture();
    const id = await drives.create("base");
    expect(await vercelDrives(options).create("base")).toBe(id);
    expect(calls).toEqual(["GET", "POST"]);
    await drives.withMount(id, async (plan) => {
      expect(plan).toEqual({ region: "iad1", failoverRegions: [], mounts: { "/workspace": { mode: "read-write", drive: id } } });
      await expect(drives.destroy(id)).rejects.toThrow("busy");
    });
    await drives.withSnapshot(id, async (plan) => {
      expect(plan.mounts).toEqual({ "/workspace": { mode: "snapshot", drive: id } });
      expect(JSON.stringify(plan)).not.toContain("fake-secret");
    });
    const child = await drives.fork(id, "child");
    expect(records.get(child)?.parentDriveId).toBe(records.get(id)?.id);
    expect(readFileSync(options.statePath).includes("fake-secret")).toBe(false);
    await drives.destroy(child);
    await drives.destroy(child);
    expect([...records.keys()]).toEqual([id]);
    await drives.destroy(id);
    expect(records.size).toBe(0);
  });

  it("passes the read plan through Sandbox.create and refreshes credentials at the transport boundary", async () => {
    const { options } = fixture();
    let lookups = 0;
    const drives = vercelDrives({
      ...options,
      token: undefined,
      credentialProvider: {
        get: async () => {
          lookups++;
          return "fake-secret";
        }
      }
    });
    const id = await drives.create("base");
    await drives.withSnapshot(id, async (plan) => {
      let sent: unknown;
      await expect(
        Sandbox.create({
          ...plan,
          token: "fake-secret",
          projectId: options.binding.project,
          teamId: options.binding.account,
          fetch: async (input, init) => {
            sent = await new Request(input, init).json();
            return Response.json({ error: { message: "Captured offline" } }, { status: 400 });
          }
        })
      ).rejects.toThrow();
      expect(sent).toMatchObject({ region: "iad1", mounts: { "/workspace": { drive: id, mode: "snapshot" } } });
    });
    expect(lookups).toBe(3);
  });

  it("denies scope changes before transport and detects project, region, identity and writer drift", async () => {
    const { drives, records, calls, options } = fixture();
    const id = await drives.create("base");
    for (const override of [{ owner: "bob" }, { region: "sfo1" }, { binding: { account: "team_x", project: "prj_y" } }]) {
      await expect(vercelDrives({ ...options, ...override }).destroy(id)).rejects.toThrow("ownership");
    }
    expect(calls).toEqual(["GET", "POST"]);
    const original = records.get(id)!;
    for (const drift of [{ projectId: "prj_y" }, { region: "sfo1" }, { id: "different" }, { currentSessionId: "active" }]) {
      records.set(id, { ...original, ...drift });
      await expect(drives.withMount(id, async () => {})).rejects.toThrow();
      await expect(drives.destroy(id)).rejects.toThrow();
    }
    expect(calls).not.toContain("DELETE");
  });

  it("refuses to adopt existing resources and never retries uncertain creates", async () => {
    const { drives, calls, fail } = fixture();
    fail("collision");
    await expect(drives.create("base")).rejects.toThrow("adopt");
    fail("lost");
    await expect(drives.create("base")).rejects.toThrow("unresolved");
    await expect(drives.create("base")).rejects.toThrow("unresolved");
    expect(calls).toEqual(["GET", "GET", "POST"]);
  });

  it("reconciles a lost delete response without sending a second delete", async () => {
    const { drives, calls, fail } = fixture();
    const id = await drives.create("base");
    fail("delete");
    await expect(drives.destroy(id)).rejects.toThrow("unconfirmed");
    await drives.destroy(id);
    expect(calls.slice(-3)).toEqual(["GET", "DELETE", "GET"]);
  });
});
