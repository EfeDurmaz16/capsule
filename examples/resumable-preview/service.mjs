import { CloudRunClient } from "@capsule-sdk/cloud-run";
import { providerErrorStatus, readBoundedText, resourceLocator } from "@capsule-sdk/core";
import { GoogleAuth } from "google-auth-library";

const ownerLabel = "capsule-owner";

export function createServiceResource(config, dependencies = {}) {
  const { gcpProject, gcpProjectNumber, location, image, serviceAccount } = config;
  if (typeof gcpProject !== "string" || !/^(?:[a-z][a-z0-9-]*[a-z0-9]|[0-9]+)$/.test(gcpProject) || !/^[a-z]+-[a-z]+[0-9]+$/.test(location))
    throw new Error("Invalid Cloud Run scope.");
  if (gcpProjectNumber !== undefined && !/^[0-9]+$/.test(gcpProjectNumber)) throw new Error("Invalid Cloud Run project number.");
  if (typeof image !== "string" || !/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(image)) throw new Error("The preview image must use an immutable sha256 digest.");
  if (typeof serviceAccount !== "string" || !/^[^@\s]+@[^@\s]+\.gserviceaccount\.com$/.test(serviceAccount))
    throw new Error("A runtime service account is required.");
  const client = dependencies.client ?? new CloudRunClient({ projectId: gcpProject, location });
  const request = dependencies.fetch ?? fetch;
  const getIdToken =
    dependencies.getIdToken ??
    (async (audience) => {
      const auth = await new GoogleAuth().getIdTokenClient(audience);
      return auth.idTokenProvider.fetchIdToken(audience);
    });

  function fullName(name, project = gcpProject) {
    if (!/^[a-z](?:[a-z0-9-]{0,47}[a-z0-9])?$/.test(name)) throw new Error("Invalid Cloud Run service name.");
    return `projects/${project}/locations/${location}/services/${name}`;
  }

  async function read(name) {
    const path = fullName(name);
    let service;
    try {
      service = await client.getService(path);
    } catch (error) {
      if (providerErrorStatus(error) === 404) return null;
      throw error;
    }
    const scoped = service?.name === path || (gcpProjectNumber !== undefined && service?.name === fullName(name, gcpProjectNumber));
    if (typeof service?.uid !== "string" || !service.uid || !scoped) throw new Error("Unexpected Cloud Run service identity.");
    return service;
  }

  function assertOwner(service, id, owner) {
    if (!service || !id || !owner || service.uid !== id || service.labels?.[ownerLabel] !== owner)
      throw new Error("Cloud Run service ownership or UID changed.");
  }

  async function wait(name, operation, verb) {
    const terminal = await client.awaitOperation(operation, {
      operation: verb,
      resource: resourceLocator({ provider: "cloud-run", kind: "service", nativeId: fullName(name) })
    });
    if (terminal.error || !terminal.done) throw new Error(`Cloud Run ${verb} did not succeed.`);
    return terminal.response;
  }

  return {
    async find(name, owner) {
      const service = await read(name);
      return service ? { id: service.uid, owned: Boolean(owner) && service.labels?.[ownerLabel] === owner } : null;
    },

    async create(name, owner, databaseUri) {
      fullName(name);
      if (typeof owner !== "string" || !/^[a-z0-9_-]{1,63}$/.test(owner)) throw new Error("Invalid Cloud Run ownership label.");
      const op = await client.createService(name, {
        labels: { [ownerLabel]: owner },
        invokerIamDisabled: false,
        template: {
          serviceAccount,
          executionEnvironment: "EXECUTION_ENVIRONMENT_GEN2",
          scaling: { minInstanceCount: 0, maxInstanceCount: 1 },
          maxInstanceRequestConcurrency: 1,
          timeout: "30s",
          containers: [{ image, resources: { limits: { cpu: "1", memory: "512Mi" }, cpuIdle: true }, env: [{ name: "DATABASE_URL", value: databaseUri }] }]
        }
      });
      const created = await wait(name, op, "service.deploy");
      const service = await read(name);
      assertOwner(service, created?.uid, owner);
      return { id: service.uid, owned: true };
    },

    async remove(name, id, owner) {
      const service = await read(name);
      if (!service) return;
      assertOwner(service, id, owner);
      if (typeof service.etag !== "string" || !service.etag) throw new Error("Cloud Run service has no delete precondition.");
      try {
        const op = await client.deleteService(fullName(name), { etag: service.etag });
        await wait(name, op, "service.delete");
      } catch (error) {
        if (providerErrorStatus(error) !== 404 || (await read(name)) !== null) throw error;
      }
    },

    async check(name, id, owner, branchId) {
      const service = await read(name);
      assertOwner(service, id, owner);
      const revision = service.latestCreatedRevision;
      if (!revision || revision !== service.latestReadyRevision || service.reconciling || service.terminalCondition?.state !== "CONDITION_SUCCEEDED") {
        throw new Error("Cloud Run preview revision is not ready.");
      }
      if (service.invokerIamDisabled || service.template?.containers?.[0]?.image !== image) throw new Error("Unexpected Cloud Run invocation policy or image.");
      const uri = new URL(service.uri);
      if (uri.protocol !== "https:" || !uri.hostname.endsWith(".run.app") || uri.port || uri.username || uri.password || uri.href !== uri.origin + "/") {
        throw new Error("Invalid Cloud Run service URI.");
      }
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
      const health = JSON.parse(text);
      if (
        typeof branchId !== "string" ||
        !branchId ||
        health.database !== "ok" ||
        health.branchId !== branchId ||
        health.revision !== revision.split("/").at(-1)
      ) {
        throw new Error("Cloud Run health check did not confirm the preview branch and revision.");
      }
      return { url: uri.origin, revision: health.revision, branchId: health.branchId };
    }
  };
}
