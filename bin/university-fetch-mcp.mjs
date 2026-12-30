#!/usr/bin/env node
import { closePipeBrowsers } from "../src/browser/context.mjs";
import { closeMoodleVpnSession } from "../src/core/vpn.mjs";
import { startStdioMcpServer } from "../src/mcp/server.mjs";

const server = startStdioMcpServer();

let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  await Promise.allSettled([closeMoodleVpnSession(), closePipeBrowsers()]);
  process.exit(code);
}

process.stdin.on("end", () => {
  void server.whenIdle().then(() => shutdown(0));
});
process.on("SIGINT", () => {
  void shutdown(0);
});
process.on("SIGTERM", () => {
  void shutdown(0);
});
