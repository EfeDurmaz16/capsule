import { afterEach, expect, test, vi } from "vitest";
import { main, parse } from "./index.js";

const args = ["edge", "logs", "--adapter", "vercel", "--project-id", "prj_example", "--id", "dpl_example", "--json"];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test("edge logs applies the explicit deadline to idle streams and cancels at a record cap", async () => {
  const cancel = vi.fn();
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.pathname).toBe("/v1/projects/prj_example/deployments/dpl_example/runtime-logs");
    expect(init.method).toBe("GET");
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"message":"preview"}\n'));
      },
      cancel
    });
    return new Response(stream);
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv("VERCEL_TOKEN", "test-token");
  const print = vi.spyOn(console, "log").mockImplementation(() => undefined);
  await main([...args, "--deadline-ms", "50"]);
  await main([...args, "--limit", "1"]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(cancel).toHaveBeenCalledTimes(2);
  const results = print.mock.calls.map(([text]) => JSON.parse(String(text)));
  expect(results[0]).toMatchObject({ logs: [{ message: "preview" }], truncation: { truncated: true, reason: "deadline", limit: 50 } });
  expect(results[1]).toMatchObject({ logs: [{ message: "preview" }], truncation: { truncated: true, reason: "records", limit: 1 } });
});

test("edge logs rejects invalid bounds and deploy flags before any request", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  for (const extra of [
    ["--deadline-ms", "0"],
    ["--limit", "1.5"],
    ["--limit", "9007199254740992"],
    ["--route", "example/*"],
    ["--id", " "]
  ]) {
    await expect(main([...args, ...extra])).rejects.toMatchObject({ exitCode: 2 });
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(parse(["edge", "logs", "--name", "my-deployment", "--adapter", "vercel"]).rest).toEqual(["logs"]);
  expect(() => parse(["edge", "logs", "--name", "my-deployment", "--deadline-ms", "100"])).toThrow("requires edge logs");
  expect(() => parse(["edge", "logs", "--adapter", "cloudflare"])).toThrow("--adapter vercel");
  expect(parse([...args, "--deadline-ms", "70000"])).toMatchObject({ deadlineMs: 70000 });
  expect(parse(args)).not.toHaveProperty("deadlineMs");
});
