import { Capsule } from "@capsule-sdk/core";
import { expect, it, vi } from "vitest";
import { modal, type ModalAdapterOptions } from "./index.js";

type ModalClient = NonNullable<ModalAdapterOptions["client"]>;
type CreateSandbox = ModalClient["sandboxes"]["create"];

it("forwards sandbox creation timeouts in milliseconds and leaves omitted timeouts undefined", async () => {
  const unused = async (): Promise<never> => {
    throw new Error("Unexpected Modal client call");
  };
  const create = vi.fn<CreateSandbox>(async () => ({
    sandboxId: "sb-1",
    exec: unused,
    open: unused,
    terminate: unused
  }));
  const capsule = new Capsule({
    adapter: modal({
      client: {
        apps: { fromName: async () => ({ appId: "app-1" }) },
        images: { fromRegistry: (tag) => ({ tag }) },
        sandboxes: { create, fromId: unused }
      }
    })
  });

  await capsule.sandbox.create({ timeoutMs: 1501 });
  await capsule.sandbox.create({});

  expect(create.mock.calls.map(([, , options]) => options?.timeoutMs)).toStrictEqual([1501, undefined]);
});
