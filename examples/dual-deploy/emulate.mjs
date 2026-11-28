import { createServer } from "node:http";
import { loadConfig } from "./config.mjs";

const { config, binding } = loadConfig(process.argv[2]);
const emulator = binding.makeEmulator(config);
const server = createServer((req, res) =>
  Promise.resolve(emulator.handle(req, res)).catch(() => {
    res.writeHead(500).end("Emulator request failed");
  })
);
server.listen(Number(process.argv[3] ?? 8080), "127.0.0.1", () => {
  console.log("http://127.0.0.1:" + server.address().port);
});
