import manifest from "../package.json" with { type: "json" };
import { describe, expect, it } from "vitest";
import { AdapterExecutionError, Capsule, ProviderRetryableError, ProviderValidationError, defaultCaptureBounds, runAdapterContract } from "@capsule-sdk/core";
import { kubernetes, kubernetesCapabilities } from "./index.js";

function k8sError(code: number, reason: string, message = reason): Error {
  return Object.assign(new Error(message), { statusCode: code, body: { kind: "Status", code, reason, message } });
}

function failingKubernetes(error: Error) {
  return kubernetes({
    namespace: "jobs",
    clients: {
      batch: { createNamespacedJob: async () => ({}), readNamespacedJob: async () => Promise.reject(error) },
      apps: { createNamespacedDeployment: async () => ({}) },
      core: { createNamespacedService: async () => ({}) }
    }
  });
}

describe("kubernetes adapter", () => {
  it("runs the shared adapter contract suite and classifies provider failures", async () => {
    await runAdapterContract(failingKubernetes(k8sError(503, "ServiceUnavailable", "the server is currently unable to handle the request")), {
      failureScenarios: [
        {
          name: "Kubernetes API unavailability surfaces as a retryable provider error",
          exercise: (capsule) => capsule.job.status({ id: "build-job" }),
          expectError: (error) => {
            expect(error).toBeInstanceOf(ProviderRetryableError);
            expect((error as AdapterExecutionError).cause).toMatchObject({ providerError: { category: "retryable", retryable: true, status: 503 } });
          }
        }
      ]
    });
  });

  it("classifies Kubernetes conflict failures as validation provider errors", async () => {
    const capsule = new Capsule({ adapter: failingKubernetes(k8sError(409, "AlreadyExists", 'jobs.batch "build-job" already exists')) });

    let thrown: unknown;
    try {
      await capsule.job.status({ id: "build-job" });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ProviderValidationError);
    expect((thrown as Error).message).toBe('jobs.batch "build-job" already exists');
    expect((thrown as AdapterExecutionError).cause).toMatchObject({ providerError: { category: "validation", retryable: false, status: 409 } });
  });

  it("declares job and service capabilities", () => {
    expect(kubernetesCapabilities.job?.run).toBe("native");
    expect(kubernetesCapabilities.job?.status).toBe("native");
    expect(kubernetesCapabilities.job?.cancel).toBe("native");
    expect(kubernetesCapabilities.job?.logs).toBe("native");
    expect(kubernetesCapabilities.service?.deploy).toBe("native");
    expect(kubernetesCapabilities.service?.status).toBe("native");
    expect(kubernetesCapabilities.service?.delete).toBe("native");
    expect(kubernetesCapabilities.service?.logs).toBe("native");
    expect(kubernetesCapabilities.service?.url).toBe("experimental");
  });

  it("creates a Kubernetes Job from RunJobSpec", async () => {
    const calls: Array<{ namespace: string; body: any }> = [];
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "capsule",
        clients: {
          batch: {
            createNamespacedJob: async (input) => {
              calls.push(input);
              return { metadata: { uid: "job-uid", name: "build-job" } };
            }
          },
          apps: { createNamespacedDeployment: async () => ({}) },
          core: { createNamespacedService: async () => ({}) }
        }
      }),
      receipts: true
    });

    const run = await capsule.job.run({
      name: "Build Job",
      image: "node:22",
      command: ["node", "index.js"],
      env: { NODE_ENV: "test" },
      timeoutMs: 45_000,
      resources: { cpu: 1, memoryMb: 512 },
      labels: { "capsule.dev/example": "true" },
      idempotencyKey: "k8s-job-key"
    });

    expect(run.id).toBe("build-job");
    expect(run.status).toBe("running");
    expect(run.receipt?.type).toBe("job.run");
    expect(run.receipt?.metadata).toMatchObject({
      providerApiVersion: "batch/v1",
      runtimeVersion: process.version,
      adapterVersion: manifest.version,
      kubernetesName: "build-job",
      uid: "job-uid"
    });
    expect(calls[0]?.namespace).toBe("capsule");
    expect(calls[0]?.body).toMatchObject({
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: { name: "build-job", labels: { capsule_operation_scope: "job_run" } },
      spec: {
        activeDeadlineSeconds: 45,
        template: {
          spec: {
            restartPolicy: "Never",
            containers: [
              {
                name: "main",
                image: "node:22",
                command: ["node"],
                args: ["index.js"],
                env: [{ name: "NODE_ENV", value: "test" }],
                resources: { limits: { cpu: "1", memory: "512Mi" } }
              }
            ]
          }
        }
      }
    });
  });

  it("reads Kubernetes Job status phases from the Batch API", async () => {
    const jobs: Record<string, any> = {
      queued: { metadata: { name: "queued", uid: "uid-queued" }, status: {} },
      running: { metadata: { name: "running" }, status: { active: 1 } },
      succeeded: { metadata: { name: "succeeded" }, status: { conditions: [{ type: "Complete", status: "True" }] } },
      failed: { metadata: { name: "failed" }, status: { conditions: [{ type: "Failed", status: "True" }] } },
      deleted: { metadata: { name: "deleted", deletionTimestamp: "2026-05-13T00:00:00Z" }, status: { active: 1 } }
    };
    const reads: Array<{ namespace: string; name: string }> = [];
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "jobs",
        clients: {
          batch: {
            createNamespacedJob: async () => ({}),
            readNamespacedJob: async (input) => {
              reads.push(input);
              return jobs[input.name];
            },
            deleteNamespacedJob: async () => ({})
          },
          apps: { createNamespacedDeployment: async () => ({}) },
          core: { createNamespacedService: async () => ({}) }
        }
      })
    });

    await expect(capsule.job.status({ id: "queued" })).resolves.toMatchObject({ id: "queued", provider: "kubernetes", status: "queued" });
    await expect(capsule.job.status({ id: "running" })).resolves.toMatchObject({ id: "running", provider: "kubernetes", status: "running" });
    await expect(capsule.job.status({ id: "succeeded" })).resolves.toMatchObject({ id: "succeeded", provider: "kubernetes", status: "succeeded" });
    await expect(capsule.job.status({ id: "failed" })).resolves.toMatchObject({ id: "failed", provider: "kubernetes", status: "failed" });
    await expect(capsule.job.status({ id: "deleted" })).resolves.toMatchObject({ id: "deleted", provider: "kubernetes", status: "cancelled" });
    expect(reads).toEqual([
      { namespace: "jobs", name: "queued" },
      { namespace: "jobs", name: "running" },
      { namespace: "jobs", name: "succeeded" },
      { namespace: "jobs", name: "failed" },
      { namespace: "jobs", name: "deleted" }
    ]);
  });

  it("maps cancel to an explicit foreground Job deletion request", async () => {
    const deletes: Array<{ namespace: string; name: string; gracePeriodSeconds?: number; propagationPolicy?: string; body?: unknown }> = [];
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "jobs",
        clients: {
          batch: {
            createNamespacedJob: async () => ({}),
            readNamespacedJob: async () => ({}),
            deleteNamespacedJob: async (input) => {
              deletes.push(input);
              return { metadata: { name: input.name, uid: "job-uid" } };
            }
          },
          apps: { createNamespacedDeployment: async () => ({}) },
          core: { createNamespacedService: async () => ({}) }
        }
      })
    });

    await expect(capsule.job.cancel({ id: "build-job", reason: "user requested stop" })).resolves.toMatchObject({
      id: "build-job",
      provider: "kubernetes",
      status: "cancelling",
      metadata: {
        namespace: "jobs",
        kubernetesName: "build-job",
        reason: "user requested stop",
        semantics: "delete-job-foreground"
      }
    });
    expect(deletes).toEqual([
      {
        namespace: "jobs",
        name: "build-job",
        gracePeriodSeconds: 0,
        propagationPolicy: "Foreground",
        body: {
          apiVersion: "v1",
          kind: "DeleteOptions",
          gracePeriodSeconds: 0,
          propagationPolicy: "Foreground"
        }
      }
    ]);
  });

  it("reads Job pod logs through the selector and redacts literal pod env values", async () => {
    const lists: Array<{ namespace: string; labelSelector?: string }> = [];
    const logReads: Array<{
      namespace: string;
      name: string;
      container?: string;
      follow?: boolean;
      sinceSeconds?: number;
      stream?: "Stdout" | "Stderr";
      tailLines?: number;
      timestamps?: boolean;
    }> = [];
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "jobs",
        clients: {
          batch: {
            createNamespacedJob: async () => ({}),
            readNamespacedJob: async () => ({
              metadata: { name: "build-job", uid: "job-uid" },
              spec: {
                selector: {
                  matchLabels: { "batch.kubernetes.io/job-name": "build-job", "capsule.dev/run": "abc" },
                  matchExpressions: [{ key: "capsule.dev/component", operator: "In", values: ["worker", "runner"] }]
                }
              },
              status: { active: 1 }
            })
          },
          apps: { createNamespacedDeployment: async () => ({}) },
          core: {
            createNamespacedService: async () => ({}),
            listNamespacedPod: async (input) => {
              lists.push(input);
              return {
                items: [
                  {
                    metadata: { name: "build-job-pod" },
                    spec: { containers: [{ name: "main", env: [{ name: "SECRET", value: "shh" }] }] }
                  }
                ]
              };
            },
            readNamespacedPodLog: async (input) => {
              logReads.push(input);
              return "2026-05-13T10:00:00Z stdout shh\n2026-05-13T10:00:01Z stderr shh\n";
            }
          }
        }
      }),
      policy: { secrets: { redactFromLogs: true } },
      receipts: true
    });

    const logs = await capsule.job.logs({ id: "build-job", since: "2026-05-13T09:59:50Z", limit: 10, follow: false });

    expect(lists).toEqual([
      { namespace: "jobs", labelSelector: "batch.kubernetes.io/job-name=build-job,capsule.dev/run=abc,capsule.dev/component in (worker,runner)" }
    ]);
    expect(logReads).toEqual([
      {
        namespace: "jobs",
        name: "build-job-pod",
        container: "main",
        sinceSeconds: expect.any(Number),
        tailLines: 10,
        limitBytes: defaultCaptureBounds.maxBytes,
        timestamps: true
      }
    ]);
    expect(logs).toMatchObject({
      id: "build-job",
      provider: "kubernetes",
      logs: [
        { timestamp: "2026-05-13T10:00:00Z", stream: "stdout", message: "stdout [REDACTED]" },
        { timestamp: "2026-05-13T10:00:01Z", stream: "stdout", message: "stderr [REDACTED]" }
      ],
      metadata: {
        namespace: "jobs",
        selector: "batch.kubernetes.io/job-name=build-job,capsule.dev/run=abc,capsule.dev/component in (worker,runner)",
        selectorSource: "job.spec.selector",
        podNames: ["build-job-pod"],
        redactedFromPodEnv: true
      }
    });
    expect(logs.receipt?.type).toBe("job.logs");
  });

  it("rejects Job logs when the Job has no selector", async () => {
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "jobs",
        clients: {
          batch: {
            createNamespacedJob: async () => ({}),
            readNamespacedJob: async () => ({ metadata: { name: "selectorless" }, spec: {}, status: {} })
          },
          apps: { createNamespacedDeployment: async () => ({}) },
          core: {
            createNamespacedService: async () => ({}),
            listNamespacedPod: async () => ({ items: [] }),
            readNamespacedPodLog: async () => ""
          }
        }
      })
    });

    await expect(capsule.job.logs({ id: "selectorless" })).rejects.toThrow(AdapterExecutionError);
  });

  it("rejects Kubernetes follow-mode logs until streaming is explicitly modeled", async () => {
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "jobs",
        clients: {
          batch: {
            createNamespacedJob: async () => ({}),
            readNamespacedJob: async () => ({ metadata: { name: "build-job" }, spec: { selector: { matchLabels: { app: "build" } } }, status: {} })
          },
          apps: { createNamespacedDeployment: async () => ({}) },
          core: {
            createNamespacedService: async () => ({}),
            listNamespacedPod: async () => ({ items: [] }),
            readNamespacedPodLog: async () => ""
          }
        }
      })
    });

    await expect(capsule.job.logs({ id: "build-job", follow: true })).rejects.toThrow("follow mode is not supported");
  });

  it("serializes expression-only Job selectors", async () => {
    const lists: Array<{ namespace: string; labelSelector?: string }> = [];
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "jobs",
        clients: {
          batch: {
            createNamespacedJob: async () => ({}),
            readNamespacedJob: async () => ({
              metadata: { name: "expr-job" },
              spec: {
                selector: {
                  matchExpressions: [
                    { key: "job-tier", operator: "Exists" },
                    { key: "phase", operator: "NotIn", values: ["done"] }
                  ]
                }
              },
              status: {}
            })
          },
          apps: { createNamespacedDeployment: async () => ({}) },
          core: {
            createNamespacedService: async () => ({}),
            listNamespacedPod: async (input) => {
              lists.push(input);
              return { items: [] };
            },
            readNamespacedPodLog: async () => ""
          }
        }
      })
    });

    await capsule.job.logs({ id: "expr-job" });

    expect(lists).toEqual([{ namespace: "jobs", labelSelector: "job-tier,phase notin (done)" }]);
  });

  it("creates a Deployment and Service from DeployServiceSpec", async () => {
    const deployments: Array<{ namespace: string; body: any }> = [];
    const services: Array<{ namespace: string; body: any }> = [];
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "preview",
        clients: {
          batch: { createNamespacedJob: async () => ({}) },
          apps: {
            createNamespacedDeployment: async (input) => {
              deployments.push(input);
              return { metadata: { uid: "deployment-uid", name: "api" } };
            }
          },
          core: {
            createNamespacedService: async (input) => {
              services.push(input);
              return { metadata: { uid: "service-uid", name: "api" } };
            }
          }
        }
      }),
      receipts: true
    });

    const deployment = await capsule.service.deploy({
      name: "api",
      image: "ghcr.io/example/api:latest",
      ports: [{ port: 8080, public: true, protocol: "http" }],
      scale: { min: 2 },
      healthcheck: { path: "/healthz" },
      env: { NODE_ENV: "production" },
      idempotencyKey: "k8s-service-key"
    });

    expect(deployment).toMatchObject({
      id: "api",
      provider: "kubernetes",
      status: "deploying",
      url: "http://api.preview.svc.cluster.local:8080"
    });
    expect(deployment.receipt?.type).toBe("service.deploy");
    expect(deployment.receipt?.resource).toMatchObject({ id: "api", name: "api" });
    expect(deployment.receipt?.metadata).toMatchObject({ deploymentUid: "deployment-uid", serviceUid: "service-uid" });
    expect(deployments[0]?.body).toMatchObject({
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { labels: { capsule_operation_scope: "service_deploy" } },
      spec: {
        replicas: 2,
        template: {
          spec: {
            containers: [{ image: "ghcr.io/example/api:latest", ports: [{ containerPort: 8080, protocol: "TCP" }] }]
          }
        }
      }
    });
    expect(services[0]?.body).toMatchObject({
      apiVersion: "v1",
      kind: "Service",
      metadata: { labels: { capsule_operation_scope: "service_deploy" } },
      spec: { type: "LoadBalancer", ports: [{ port: 8080, targetPort: 8080, protocol: "TCP" }] }
    });
  });

  it("returns a service id that can be used for later status and delete calls", async () => {
    const reads: Array<{ namespace: string; name: string }> = [];
    const deletions = {
      deployments: [] as Array<{ namespace: string; name: string }>,
      services: [] as Array<{ namespace: string; name: string }>
    };
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "preview",
        clients: {
          batch: { createNamespacedJob: async () => ({}) },
          apps: {
            createNamespacedDeployment: async () => ({ metadata: { uid: "deployment-uid", name: "api" } }),
            readNamespacedDeployment: async (input) => {
              // A foreground delete is finished once the object can no longer be read.
              if (deletions.deployments.length > 0) throw k8sError(404, "NotFound");
              reads.push(input);
              return { metadata: { uid: "deployment-uid", name: input.name }, spec: { replicas: 1 }, status: { readyReplicas: 1, availableReplicas: 1 } };
            },
            deleteNamespacedDeployment: async (input) => {
              deletions.deployments.push(input);
              return { metadata: { uid: "deployment-uid", name: input.name, deletionTimestamp: "2026-10-27T00:00:00Z" } };
            }
          },
          core: {
            createNamespacedService: async () => ({ metadata: { uid: "service-uid", name: "api" } }),
            readNamespacedService: async (input) => {
              if (deletions.services.length > 0) throw k8sError(404, "NotFound");
              reads.push(input);
              return { metadata: { uid: "service-uid", name: input.name }, spec: { ports: [{ port: 8080 }] } };
            },
            deleteNamespacedService: async (input) => {
              deletions.services.push(input);
              return { metadata: { uid: "service-uid", name: input.name, deletionTimestamp: "2026-10-27T00:00:00Z" } };
            }
          }
        }
      })
    });

    const deployment = await capsule.service.deploy({ name: "api", image: "ghcr.io/example/api:latest", ports: [{ port: 8080 }] });

    await expect(capsule.service.status({ id: deployment.id })).resolves.toMatchObject({ id: "api", status: "ready" });
    await expect(capsule.service.delete({ id: deployment.id })).resolves.toMatchObject({ id: "api", status: "deleted" });
    expect(reads).toEqual([
      { namespace: "preview", name: "api" },
      { namespace: "preview", name: "api" }
    ]);
    expect(deletions.deployments[0]).toMatchObject({ namespace: "preview", name: "api" });
    expect(deletions.services[0]).toMatchObject({ namespace: "preview", name: "api" });
  });

  it("best-effort deletes the Deployment when Service creation fails during deploy", async () => {
    const deletions: Array<{ namespace: string; name: string; gracePeriodSeconds?: number; propagationPolicy?: string; body?: unknown }> = [];
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "preview",
        clients: {
          batch: { createNamespacedJob: async () => ({}) },
          apps: {
            createNamespacedDeployment: async () => ({ metadata: { uid: "deployment-uid", name: "api" } }),
            deleteNamespacedDeployment: async (input) => {
              deletions.push(input);
              return { metadata: { uid: "deployment-uid", name: input.name } };
            }
          },
          core: {
            createNamespacedService: async () => {
              throw new Error("service create failed");
            }
          }
        }
      })
    });

    await expect(capsule.service.deploy({ name: "api", image: "ghcr.io/example/api:latest", ports: [{ port: 8080 }] })).rejects.toThrow(
      "service create failed"
    );
    expect(deletions).toEqual([
      {
        namespace: "preview",
        name: "api",
        gracePeriodSeconds: 0,
        propagationPolicy: "Foreground",
        body: {
          apiVersion: "v1",
          kind: "DeleteOptions",
          gracePeriodSeconds: 0,
          propagationPolicy: "Foreground"
        }
      }
    ]);
  });

  it("reads Deployment and LoadBalancer Service status with an external URL", async () => {
    const reads = {
      deployments: [] as Array<{ namespace: string; name: string }>,
      services: [] as Array<{ namespace: string; name: string }>
    };
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "preview",
        clients: {
          batch: { createNamespacedJob: async () => ({}) },
          apps: {
            createNamespacedDeployment: async () => ({}),
            readNamespacedDeployment: async (input) => {
              reads.deployments.push(input);
              return {
                metadata: { name: "api", uid: "deployment-uid" },
                spec: { replicas: 2 },
                status: { readyReplicas: 2, availableReplicas: 2 }
              };
            },
            deleteNamespacedDeployment: async () => ({})
          },
          core: {
            createNamespacedService: async () => ({}),
            readNamespacedService: async (input) => {
              reads.services.push(input);
              return {
                metadata: { name: "api", uid: "service-uid" },
                spec: { type: "LoadBalancer", ports: [{ port: 8080 }] },
                status: { loadBalancer: { ingress: [{ hostname: "api.example.test" }] } }
              };
            },
            deleteNamespacedService: async () => ({})
          }
        }
      }),
      receipts: true
    });

    const status = await capsule.service.status({ id: "api" });

    expect(status).toMatchObject({
      id: "api",
      provider: "kubernetes",
      name: "api",
      status: "ready",
      url: "http://api.example.test:8080"
    });
    expect(status.receipt?.type).toBe("service.status");
    expect(reads.deployments).toEqual([{ namespace: "preview", name: "api" }]);
    expect(reads.services).toEqual([{ namespace: "preview", name: "api" }]);
  });

  it("falls back to the cluster-local Service URL when LoadBalancer ingress is not assigned", async () => {
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "internal",
        clients: {
          batch: { createNamespacedJob: async () => ({}) },
          apps: {
            createNamespacedDeployment: async () => ({}),
            readNamespacedDeployment: async () => ({
              metadata: { name: "worker" },
              spec: { replicas: 1 },
              status: { readyReplicas: 0, availableReplicas: 0 }
            })
          },
          core: {
            createNamespacedService: async () => ({}),
            readNamespacedService: async () => ({
              metadata: { name: "worker" },
              spec: { type: "ClusterIP", ports: [{ port: 9090 }] },
              status: {}
            })
          }
        }
      })
    });

    await expect(capsule.service.status({ id: "worker" })).resolves.toMatchObject({
      status: "deploying",
      url: "http://worker.internal.svc.cluster.local:9090"
    });
  });

  it("deletes the Deployment and Service in the configured namespace", async () => {
    const deletions = {
      deployments: [] as Array<{ namespace: string; name: string; gracePeriodSeconds?: number; propagationPolicy?: string; body?: unknown }>,
      services: [] as Array<{ namespace: string; name: string; gracePeriodSeconds?: number; propagationPolicy?: string; body?: unknown }>
    };
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "preview",
        clients: {
          batch: { createNamespacedJob: async () => ({}) },
          apps: {
            createNamespacedDeployment: async () => ({}),
            deleteNamespacedDeployment: async (input) => {
              deletions.deployments.push(input);
              return { metadata: { name: input.name, uid: "deployment-uid", deletionTimestamp: "2026-10-27T00:00:00Z" } };
            },
            readNamespacedDeployment: async () => {
              throw k8sError(404, "NotFound");
            }
          },
          core: {
            createNamespacedService: async () => ({}),
            deleteNamespacedService: async (input) => {
              deletions.services.push(input);
              // A Service with nothing left to finalize is removed at once and the API returns a Status.
              return { kind: "Status", apiVersion: "v1", status: "Success", details: { name: input.name, kind: "services" } } as never;
            }
          }
        }
      }),
      receipts: true
    });

    await expect(capsule.service.delete({ id: "api", reason: "cleanup" })).resolves.toMatchObject({
      id: "api",
      provider: "kubernetes",
      status: "deleted",
      metadata: { namespace: "preview", reason: "cleanup" }
    });
    const expectedDeleteOptions = {
      apiVersion: "v1",
      kind: "DeleteOptions",
      gracePeriodSeconds: 0,
      propagationPolicy: "Foreground"
    };
    expect(deletions.deployments).toEqual([
      { namespace: "preview", name: "api", gracePeriodSeconds: 0, propagationPolicy: "Foreground", body: expectedDeleteOptions }
    ]);
    expect(deletions.services).toEqual([
      { namespace: "preview", name: "api", gracePeriodSeconds: 0, propagationPolicy: "Foreground", body: expectedDeleteOptions }
    ]);
  });

  it("reads Service pod logs through service.spec.selector", async () => {
    const lists: Array<{ namespace: string; labelSelector?: string }> = [];
    const logReads: Array<{ namespace: string; name: string; container?: string; stream?: "Stdout" | "Stderr"; tailLines?: number; timestamps?: boolean }> = [];
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "preview",
        clients: {
          batch: { createNamespacedJob: async () => ({}) },
          apps: { createNamespacedDeployment: async () => ({}) },
          core: {
            createNamespacedService: async () => ({}),
            readNamespacedService: async () => ({
              metadata: { name: "api", uid: "service-uid" },
              spec: { selector: { "app.kubernetes.io/name": "api", "app.kubernetes.io/managed-by": "capsule" } }
            }),
            listNamespacedPod: async (input) => {
              lists.push(input);
              return {
                items: [
                  {
                    metadata: { name: "api-pod-a" },
                    spec: { containers: [{ name: "web" }, { name: "sidecar" }] }
                  }
                ]
              };
            },
            readNamespacedPodLog: async (input) => {
              logReads.push(input);
              return `2026-05-13T10:01:00.123456789Z ${input.container} ready\n`;
            }
          }
        }
      })
    });

    const logs = await capsule.service.logs({ id: "api", limit: 2 });

    expect(lists).toEqual([{ namespace: "preview", labelSelector: "app.kubernetes.io/managed-by=capsule,app.kubernetes.io/name=api" }]);
    expect(logReads).toEqual([
      { namespace: "preview", name: "api-pod-a", container: "web", tailLines: 2, limitBytes: defaultCaptureBounds.maxBytes, timestamps: true },
      { namespace: "preview", name: "api-pod-a", container: "sidecar", tailLines: 2, limitBytes: defaultCaptureBounds.maxBytes, timestamps: true }
    ]);
    expect(logs).toMatchObject({
      id: "api",
      provider: "kubernetes",
      name: "api",
      logs: [
        { timestamp: "2026-05-13T10:01:00.123456789Z", stream: "stdout", message: "web ready" },
        { timestamp: "2026-05-13T10:01:00.123456789Z", stream: "stdout", message: "sidecar ready" }
      ],
      metadata: {
        namespace: "preview",
        selector: "app.kubernetes.io/managed-by=capsule,app.kubernetes.io/name=api",
        selectorSource: "service.spec.selector",
        podNames: ["api-pod-a"]
      }
    });
  });

  it("rejects Service logs when the Service has no pod selector", async () => {
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "preview",
        clients: {
          batch: { createNamespacedJob: async () => ({}) },
          apps: { createNamespacedDeployment: async () => ({}) },
          core: {
            createNamespacedService: async () => ({}),
            readNamespacedService: async () => ({ metadata: { name: "external" }, spec: { type: "ExternalName" } }),
            listNamespacedPod: async () => ({ items: [] }),
            readNamespacedPodLog: async () => ""
          }
        }
      })
    });

    await expect(capsule.service.logs({ id: "external" })).rejects.toThrow(AdapterExecutionError);
  });

  it("tags each combined log line with its source pod and pages through the pod list continue token", async () => {
    const lists: Array<{ namespace: string; labelSelector?: string; _continue?: string }> = [];
    const capsule = new Capsule({
      adapter: kubernetes({
        namespace: "preview",
        clients: {
          batch: { createNamespacedJob: async () => ({}) },
          apps: { createNamespacedDeployment: async () => ({}) },
          core: {
            createNamespacedService: async () => ({}),
            readNamespacedService: async () => ({
              metadata: { name: "api", uid: "service-uid" },
              spec: { selector: { "app.kubernetes.io/name": "api" } }
            }),
            listNamespacedPod: async (input) => {
              lists.push(input);
              // First page: two pods plus a continue token. Second page: one pod, no token.
              if (input._continue === "pods-page-2") {
                return { items: [{ metadata: { name: "api-pod-c" }, spec: { containers: [{ name: "web" }] } }], metadata: {} };
              }
              return {
                items: [
                  { metadata: { name: "api-pod-a" }, spec: { containers: [{ name: "web" }] } },
                  { metadata: { name: "api-pod-b" }, spec: { containers: [{ name: "web" }] } }
                ],
                metadata: { continue: "pods-page-2" }
              };
            },
            readNamespacedPodLog: async (input) => `2026-05-13T10:01:00Z ${input.name} up\n`
          }
        }
      })
    });

    const first = await capsule.service.logs({ id: "api", limit: 5 });
    expect(first.logs).toEqual([
      { timestamp: "2026-05-13T10:01:00Z", stream: "stdout", message: "api-pod-a up", source: "api-pod-a" },
      { timestamp: "2026-05-13T10:01:00Z", stream: "stdout", message: "api-pod-b up", source: "api-pod-b" }
    ]);
    expect(first.nextCursor).toBe("pods-page-2");
    expect(lists[0]?._continue).toBeUndefined();

    const second = await capsule.service.logs({ id: "api", limit: 5, cursor: first.nextCursor });
    expect(lists[1]?._continue).toBe("pods-page-2");
    expect(second.logs).toEqual([{ timestamp: "2026-05-13T10:01:00Z", stream: "stdout", message: "api-pod-c up", source: "api-pod-c" }]);
    expect(second.nextCursor).toBeUndefined();
  });
});
