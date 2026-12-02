// Populate a disposable Terraform v4 snapshot from a real create plan. These computed fields
// model an existing preview. The pinned providers supply all configuration and schema versions.
import { randomUUID } from "node:crypto";

export function syntheticState(plan) {
  const vars = Object.fromEntries(Object.entries(plan.variables).map(([key, { value }]) => [key, value]));
  const branch = "br-offline-preview";
  const endpoint = "ep-offline-preview";
  const host = endpoint + ".example.invalid";
  const service = `projects/${vars.project_id}/locations/${vars.region}/services/${vars.name}`;
  const revision = vars.name + "-00001-syn";
  const url = "https://synthetic-preview.run.app";
  const health = { branch_id: branch, service_revision: revision, service_url: url };
  const resources = plan.planned_values.root_module.resources.map(({ type, name, provider_name, schema_version, values }) => {
    const dependencies = [];
    switch (type) {
      case "neon_branch":
        Object.assign(values, { id: branch, logical_size: 0, parent_lsn: "0/2000000", parent_timestamp: 1700000000 });
        break;
      case "neon_endpoint":
        Object.assign(values, {
          id: endpoint,
          name: endpoint,
          branch_id: branch,
          host,
          proxy_host: host,
          region_id: "aws-us-east-1",
          autoscaling_limit_max_cu: 1,
          autoscaling_limit_min_cu: 0.25,
          compute_provisioner: "k8s-neonvm",
          disabled: false,
          host_pooling: "false",
          suspend_timeout_seconds: 300
        });
        dependencies.push("neon_branch.preview");
        break;
      case "google_cloud_run_v2_service": {
        Object.assign(values, {
          id: service,
          uid: "00000000-0000-4000-8000-000000000040",
          etag: "synthetic-etag",
          uri: url,
          urls: [url],
          latest_created_revision: service + "/revisions/" + revision,
          latest_ready_revision: service + "/revisions/" + revision,
          create_time: "2024-01-01T00:00:00Z",
          effective_annotations: {},
          generation: "1",
          observed_generation: "1",
          ingress: "INGRESS_TRAFFIC_ALL",
          launch_stage: "GA",
          reconciling: false,
          conditions: [],
          terminal_condition: [],
          traffic_statuses: []
        });
        // Google's read representation materializes defaults omitted from a create plan.
        const [template] = values.template;
        Object.assign(template, {
          annotations: {},
          encryption_key: "",
          gpu_zonal_redundancy_disabled: false,
          health_check_disabled: false,
          labels: {},
          revision: "",
          session_affinity: false
        });
        const [container] = template.containers;
        Object.assign(container, {
          args: [],
          base_image_uri: "",
          build_info: [],
          command: [],
          depends_on: [],
          name: "",
          sandbox_launcher: false,
          working_dir: ""
        });
        container.resources[0].startup_cpu_boost = false;
        Object.assign(template.scaling[0], { concurrency_utilization: 0, cpu_utilization: 0 });
        for (const env of container.env) {
          if (env.name === "EXPECTED_NEON_BRANCH_ID") env.value = branch;
          if (env.name === "PGHOST") env.value = host;
        }
        dependencies.push("neon_branch.preview", "neon_endpoint.preview");
        break;
      }
      default:
        throw new Error(`No synthetic read state for ${type}`);
    }
    return { mode: "managed", type, name, provider: `provider["${provider_name}"]`, instances: [{ schema_version, attributes: values, dependencies }] };
  });
  return {
    version: 4,
    terraform_version: plan.terraform_version,
    serial: 1,
    lineage: randomUUID(),
    resources,
    outputs: { preview_health: { value: health, type: ["object", { branch_id: "string", service_revision: "string", service_url: "string" }] } }
  };
}
