#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { agentFromEnv } from "@1claw/whisper-sdk";
import { MemoryTransport } from "@1claw/whisper-transport-memory";
import { WakuTransport } from "@1claw/whisper-transport-waku";
import { createMcpServer } from "./server.js";

// stdout carries the MCP protocol; everything else goes to stderr.
const env = process.env;
const log = { debug: (m: string) => env.WHISPER_DEBUG && console.error(`[whisper] ${m}`), warn: (m: string) => console.error(`[whisper] ${m}`) };

const agent = await agentFromEnv({
  logger: log,
  transports: {
    waku: (e) => new WakuTransport({ peers: e.WHISPER_WAKU_PEERS?.split(",").filter(Boolean) }),
    memory: () => new MemoryTransport(),
  },
});
const server = createMcpServer(agent);
await server.connect(new StdioServerTransport());
console.error(`[whisper] MCP ready as ${agent.identity.name} (${agent.id})`);

const shutdown = async () => {
  await server.close().catch(() => {});
  await agent.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("close", shutdown);
