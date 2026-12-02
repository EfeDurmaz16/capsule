import { providerErrorStatus } from "@capsule-sdk/core";
import { NeonClient } from "@capsule-sdk/neon";

const branchId = /^br-[a-z0-9-]+$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function checkName(name, owner) {
  if (!uuid.test(owner) || name !== `capsule-${owner}`) throw new Error("Invalid Neon preview owner or name.");
}

export function createNeonResource({ neonProject, neonParent, neonDatabase, neonRole }, options = {}) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(neonProject ?? "") || !branchId.test(neonParent) || !neonDatabase || !neonRole) {
    throw new Error("Set the Neon project, parent branch ID, database and role.");
  }
  const client = new NeonClient(options);
  const project = `/projects/${neonProject}`;
  const branches = project + "/branches";

  function inspect(branch, name) {
    if (!branchId.test(branch?.id) || branch.project_id !== neonProject) throw new Error("Unexpected Neon branch identity.");
    const owned =
      branch.name === name &&
      branch.parent_id === neonParent &&
      branch.id !== neonParent &&
      branch.default === false &&
      branch.protected === false &&
      !branch.primary;
    return { id: branch.id, owned };
  }

  async function read(id) {
    try {
      const { branch } = await client.request({ path: branches + "/" + id });
      if (branch?.id !== id || branch.project_id !== neonProject) throw new Error("Unexpected Neon branch identity.");
      return branch;
    } catch (error) {
      if (providerErrorStatus(error) === 404) return null;
      throw error;
    }
  }

  return {
    async find(name, owner) {
      checkName(name, owner);
      let cursor;
      let found = null;
      const cursors = new Set();
      do {
        const page = await client.request({ path: branches, query: { search: name, limit: 100, cursor } });
        for (const branch of page.branches) {
          if (branch.name !== name) continue;
          if (found) throw new Error("Ambiguous Neon branch name.");
          found = inspect(branch, name);
        }
        cursor = page.pagination?.next;
        if (cursor && (typeof cursor !== "string" || cursors.has(cursor))) throw new Error("Invalid Neon pagination cursor.");
        cursors.add(cursor);
      } while (cursor);
      return found;
    },

    async create(name, owner) {
      checkName(name, owner);
      const { branch } = await client.request({
        method: "POST",
        path: branches,
        body: { branch: { name, parent_id: neonParent }, endpoints: [{ type: "read_write" }] }
      });
      const result = inspect(branch, name);
      if (!result.owned) throw new Error("Neon returned an unexpected created branch.");
      return result;
    },

    async remove(name, id, owner) {
      checkName(name, owner);
      if (!branchId.test(id) || id === neonParent) throw new Error("Invalid Neon preview branch ID.");
      const current = await read(id);
      if (!current) return;
      if (!inspect(current, name).owned) throw new Error("Neon branch ownership changed.");
      try {
        await client.request({ method: "DELETE", path: branches + "/" + id });
      } catch (error) {
        if (providerErrorStatus(error) !== 404) throw error;
      }
      if (await read(id)) throw new Error("Neon branch deletion is unconfirmed. Retry destroy.");
    },

    async connectionUri(id) {
      if (!branchId.test(id) || id === neonParent) throw new Error("Invalid Neon preview branch ID.");
      const { uri } = await client.request({
        path: project + "/connection_uri",
        query: { branch_id: id, role_name: neonRole, database_name: neonDatabase, pooled: false }
      });
      if (typeof uri !== "string" || !/^postgres(ql)?:\/\//.test(uri)) throw new Error("Neon did not return a PostgreSQL URI.");
      return uri;
    }
  };
}
