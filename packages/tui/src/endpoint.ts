import { chmod, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes, toB64u } from "@1claw/whisper-core";
import { serveMcpHttp, type McpServerOptions } from "@1claw/whisper-mcp";
import type { WhisperAgent } from "@1claw/whisper-sdk";

export interface StableEndpoint {
  url: string;
  token: string;
  port: number;
  /** MCP client config (mcpServers.whisper) written for this endpoint. */
  configFile: string;
  sessions: () => number;
  onChange: (fn: (sessions: number) => void) => void;
  close: () => Promise<void>;
}

/**
 * Serves an agent over MCP (loopback HTTP + bearer token) on the same port and token as last time, so
 * coding agents can reconnect after a restart. Writes `mcp.json` (an MCP client config) into `dir`.
 */
export async function serveStableMcp(agent: WhisperAgent, dir: string, wantedPort?: number, server?: McpServerOptions): Promise<StableEndpoint> {
  const listeners: Array<(n: number) => void> = [];
  const endpointFile = join(dir, "mcp-endpoint.json");
  const saved = await readFile(endpointFile, "utf8").then((t) => JSON.parse(t) as { port: number; token: string }).catch(() => undefined);
  const token = saved?.token ?? toB64u(randomBytes(24));
  const serve = (port: number) => serveMcpHttp(agent, { token, port, server, onSessionChange: (n) => listeners.forEach((f) => f(n)) });
  const h = await serve(Number(wantedPort ?? saved?.port ?? 0)).catch(() => serve(0)); // port taken: fall back to a free one
  await writeFile(endpointFile, JSON.stringify({ port: h.port, token }), { mode: 0o600 });
  await chmod(endpointFile, 0o600);
  const configFile = join(dir, "mcp.json");
  const config = { mcpServers: { whisper: { type: "http", url: h.url, headers: { Authorization: `Bearer ${token}` } } } };
  await writeFile(configFile, JSON.stringify(config, null, 2), { mode: 0o600 });
  await chmod(configFile, 0o600);
  return {
    url: h.url,
    token,
    port: h.port,
    configFile,
    sessions: h.sessions,
    onChange: (f) => listeners.push(f),
    close: async () => {
      await unlink(configFile).catch(() => {});
      await h.close();
    },
  };
}
