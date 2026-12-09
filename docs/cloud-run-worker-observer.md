# Let a worker check one Cloud Run rollout

Use `createCloudRunWorkerObserver` on a trusted backend when a job needs to wait for a particular service generation. Only the backend talks to Google. The worker can receive one of five strings. It cannot select a cloud account, service, revision or URL.

```ts
import { createCloudRunWorkerObserver } from "@capsule-sdk/cloud-run";

// The backend reads these records from its own authenticated scheduler and asset registry.
const observer = createCloudRunWorkerObserver(
  {
    tenantId: assignment.tenantId,
    workerId: assignment.workerId,
    sessionId: assignment.sessionId,
    jobId: assignment.jobId,
    attemptId: assignment.attemptId,
    expiresAtMs: Math.min(assignment.expiresAtMs, Date.now() + 60_000),
    projectNumber: asset.projectNumber,
    location: asset.location,
    serviceId: asset.serviceId,
    serviceUid: asset.uid,
    generation: asset.generation,
    serviceAccountUniqueId: asset.readerAccountNumber
  },
  {
    authenticate: (request) => sessions.verifyWorker(request),
    isCurrent: (grant) => scheduler.isAuthorized(grant)
  }
);

const status = await observer.observe(request);
return Response.json({ status });
```

Implement both callbacks on the server. The first must authenticate the session and return the five identity fields, including a unique attempt ID. The second must check that the entire binding still belongs to that active attempt, that the session is valid, and that access has not been revoked. Use an authoritative store shared by all broker replicas. A claim from the worker body or a cached worker ID alone is insufficient.

The server's Application Default Credentials need permission to mint tokens for the dedicated reader account. Limit that account to `run.services.get` on the intended resource. The broker uses the cloud platform OAuth scope. Google IAM permissions define the actual provider privilege. Each observation requests a fresh 600 second credential and sends one [service GET](https://cloud.google.com/run/docs/reference/rest/v2/projects.locations.services/get). Rate limit the endpoint and back off between polls. Keep transport hooks and credentials on the server.

The grant must expire within ten minutes. Recheck the binding before obtaining credentials, immediately before each provider request and before releasing the result. Call `observer.revoke()` to permanently close this local handle and cancel pending requests. Revoke in the scheduler as well for other processes and restarts. Already minted tokens retain their own IAM lifetime. An in flight request may already have reached Google.

Only a matching [service](https://cloud.google.com/run/docs/reference/rest/v2/projects.locations.services) name, UID and generation can yield a rollout status. A reconciled success must also report that exact observed generation. After a failed reconciliation, the observed generation can still refer to the last successful deployment. A terminal failure on the requested generation takes precedence once reconciliation ends. Bind the numeric project path returned by the API. An alias or replacement service fails closed.

| Result   | Meaning                                                                     |
| -------- | --------------------------------------------------------------------------- |
| ready    | The intended generation reports successful reconciliation.                  |
| pending  | Reconciliation is in progress or the observed generation has not caught up. |
| failed   | Cloud Run reports a terminal failure on the bound generation.               |
| rejected | Access expired, was denied or cancelled, or the binding did not match.      |
| unknown  | No reliable result was available, including transport and authority errors. |

Only `ready` permits a dependent step that requires success. This check does not probe application health or grant deploy, delete or invocation access.
