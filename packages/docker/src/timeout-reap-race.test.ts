import { Capsule } from "@capsule-sdk/core";
import { expect, it } from "vitest";
import { docker, type DockerCommandResult } from "./index.js";

it("records successful timeout cleanup when the listed job container is already gone", async () => {
  const containerId = "c0ffee";
  const calls: string[][] = [];
  const runner = async (args: string[]): Promise<DockerCommandResult> => {
    calls.push(args);
    switch (args[0]) {
      case "run":
        return { exitCode: 124, stdout: "", stderr: "Command timed out after 50ms", timedOut: true };
      case "ps":
        return { exitCode: 0, stdout: `${containerId}\n`, stderr: "" };
      case "rm":
        return { exitCode: 1, stdout: "", stderr: `Error response from daemon: No such container: ${containerId}` };
      default:
        throw new Error(`Unexpected Docker command: ${args[0]}`);
    }
  };
  const adapter = docker({ checkAvailable: async () => true, runner });
  const run = await new Capsule({ adapter, receipts: true }).job.run({ image: "node:22", timeoutMs: 50 });

  expect(calls).toContainEqual(["rm", "-f", containerId]);
  expect(run.status).toBe("failed");
  expect(run.result?.exitCode).toBe(124);
  expect(run.receipt?.metadata).toMatchObject({ timedOut: true, termination: "removed", containers: [containerId] });
});
