import { expect, it } from "vitest";
import { Capsule } from "@capsule-sdk/core";
import { daytona, type DaytonaAdapterOptions } from "./index.js";

type DaytonaClient = NonNullable<DaytonaAdapterOptions["client"]>;
it("rounds Daytona exec timeouts up to seconds and preserves an omitted timeout", async () => {
  const timeouts: (number | undefined)[] = [];
  const client: DaytonaClient = {
    create: async () => ({
      id: "exec-timeout",
      process: {
        async executeCommand(_command, _cwd, _env, timeoutSeconds) {
          timeouts.push(timeoutSeconds);
          return { exitCode: 0, result: "" };
        }
      },
      fs: {
        uploadFile: async () => {},
        downloadFile: async () => Buffer.alloc(0),
        listFiles: async () => []
      },
      delete: async () => {}
    })
  };
  const box = await new Capsule({ adapter: daytona({ client }) }).sandbox.create({});

  await box.exec({ command: "true", timeoutMs: 1501 });
  await box.exec({ command: "true", timeoutMs: 1 });
  await box.exec({ command: "true" });

  expect(timeouts).toStrictEqual([2, 1, undefined]);
});
