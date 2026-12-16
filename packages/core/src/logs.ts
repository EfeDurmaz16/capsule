import type { LogEntry } from "./types.js";

export function logsFromOutput(stdout: string, stderr: string, source?: string): LogEntry[] {
  const now = new Date().toISOString();
  const logs: LogEntry[] = [];
  // Avoid building several arrays proportional to the line count of a large capture.
  const append = (stream: "stdout" | "stderr", text: string): void => {
    let start = 0;
    while (start < text.length) {
      const lf = text.indexOf("\n", start);
      const end = lf < 0 ? text.length : lf > start && text[lf - 1] === "\r" ? lf - 1 : lf;
      if (end > start) {
        const message = text.slice(start, end);
        logs.push(source ? { timestamp: now, stream, message, source } : { timestamp: now, stream, message });
      }
      if (lf < 0) break;
      start = lf + 1;
    }
  };
  append("stdout", stdout);
  append("stderr", stderr);
  return logs;
}
