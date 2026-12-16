import { expect, test } from "vitest";
import { logsFromOutput } from "./logs.js";

test("log capture keeps stream order, CRLF semantics, whitespace and a shared timestamp", () => {
  const stdout = "\n\r\nα\r\r\n \nhello\r";
  const stderr = "\r\n\nerr\n\nfinal";
  const logs = logsFromOutput(stdout, stderr, "box");
  const timestamp = logs[0]!.timestamp;
  expect(logs).toEqual([
    { timestamp, source: "box", stream: "stdout", message: "α\r" },
    { timestamp, source: "box", stream: "stdout", message: " " },
    { timestamp, source: "box", stream: "stdout", message: "hello\r" },
    { timestamp, source: "box", stream: "stderr", message: "err" },
    { timestamp, source: "box", stream: "stderr", message: "final" }
  ]);
  expect(logsFromOutput("", "\r\n\n")).toEqual([]);
  expect(logsFromOutput("line\n", "")[0]).not.toHaveProperty("source");
});
