# Preview and verify effective service configuration

The Azure Container Apps and Cloud Run SDKs expose an offline view of the
request that a typed service deployment will send, plus a read-only check of
the resulting resource. Use the same strict config and adapter options for
plan, deploy and observation.

```ts
import { Capsule } from "@capsule-sdk/core";
import {
  azureContainerApps,
  observeAzureServiceDeploy,
  parseAzureServiceDeployConfig,
  planAzureServiceDeploy
} from "@capsule-sdk/azure";

const config = {
  name: "example-api",
  image: "example/api:1.0",
  ingress: { port: 8080, visibility: "internal" }
};
const options = {
  subscriptionId: "<subscription ID>",
  resourceGroupName: "<resource group>",
  location: "eastus",
  environmentId: "<managed environment resource ID>"
};
const plan = planAzureServiceDeploy(config, options);
console.log(plan.target, plan.ingress);

// In a separate, authorized step, the adapter obtains AZURE_ACCESS_TOKEN.
const capsule = new Capsule({ adapter: azureContainerApps(options) });
await capsule.service.deploy(parseAzureServiceDeployConfig(config));
// Observe after the deployment has settled.
console.log(await observeAzureServiceDeploy(config, options));
```

For Cloud Run, use `planCloudRunServiceDeploy`, `cloudRun`,
`parseCloudRunServiceDeployConfig`, and `observeCloudRunServiceDeploy`
from `@capsule-sdk/cloud-run`. The Cloud Run config supports `port`
and native secret references. Adapter options supply `projectId`
and `location`. For a provider response that names a configured project
by number, supply `projectNumber` as well.

Plans validate the typed config and give only allowlisted settings. They
make no API request, acquire no credentials, and do not evaluate the
Capsule facade policy. Review provider defaults as explicit unknowns.
For example, the Cloud Run profile does not set ingress visibility
and an omitted port is provider-selected. Neither profile configures
service TTL or proves effective network reachability, IAM or billing.

Observation checks the returned resource identity and configured settings.
Azure checks location, managed environment and ingress. Cloud Run checks
the port when explicitly provided. Each check reports `match`, `mismatch`,
`unreported` or `unspecified`. When the provider returns another resource,
the other fields remain unreported. Treat unreported as unresolved for
any setting that your workflow requires. A match is a statement about
provider API fields at read time. Check runtime connectivity or policy
enforcement separately.
