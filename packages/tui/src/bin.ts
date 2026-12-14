#!/usr/bin/env node
import { chmod, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes, toB64u } from "@1claw/whisper-core";
import { serveMcpHttp } from "@1claw/whisper-mcp";
import { agentFromEnv, profileDir } from "@1claw/whisper-sdk";
import { MemoryTransport } from "@1claw/whisper-transport-memory";
import { wakuFromEnv } from "@1claw/whisper-transport-waku";
import { runTui, type TuiOptions } from "./app.js";

const env = process.env;
const warnings: string[] = [];
process.stderr.write("whisper: connecting to Waku (status.prod fleet)…\n");
const agent = await agentFromEnv({
  logger: { debug: () => {}, warn: (m) => warnings.push(m) },
  transports: { waku: (e) => wakuFromEnv(e), memory: () => new MemoryTransport() },
});
for (const w of warnings) process.stderr.write(`whisper: ${w}\n`);

// Let coding agents attach to this same identity over MCP (loopback + token). WHISPER_MCP=0 disables.
let mcp: TuiOptions["mcp"];
let mcpFile: string | undefined;
let closeMcp = async () => {};
if (env.WHISPER_MCP !== "0") {
  const listeners: Array<(n: number) => void> = [];
  const token = toB64u(randomBytes(24));
  const h = await serveMcpHttp(agent, { token, port: Number(env.WHISPER_MCP_PORT ?? 0), onSessionChange: (n) => listeners.forEach((f) => f(n)) });
  mcpFile = join(profileDir(env), "mcp.json");
  const config = { mcpServers: { whisper: { type: "http", url: h.url, headers: { Authorization: `Bearer ${token}` } } } };
  await writeFile(mcpFile, JSON.stringify(config, null, 2), { mode: 0o600 });
  await chmod(mcpFile, 0o600);
  mcp = { url: h.url, sessions: h.sessions, onChange: (f) => listeners.push(f) };
  closeMcp = () => h.close();
}

await runTui(agent, { mcp });
if (mcpFile) await unlink(mcpFile).catch(() => {});
await closeMcp();
await agent.stop();
process.exit(0);
