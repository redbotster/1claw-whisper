import { chmod, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, toB64u } from "@1claw/whisper-core";
import { serveMcpHttp } from "@1claw/whisper-mcp";
import { agentFromEnv, profileDir } from "@1claw/whisper-sdk";
import { MemoryTransport } from "@1claw/whisper-transport-memory";
import { logosFromEnv } from "@1claw/whisper-transport-logos";
import { runTui, type TuiOptions } from "./app.js";
import { serveA2A } from "./a2a.js";
import { applyUpdate, checkForUpdate } from "./upgrade.js";

const env = process.env;
const warnings: string[] = [];
process.stderr.write("whisper: connecting to Logos (status.prod fleet)…\n");
const agent = await agentFromEnv({
  logger: { debug: () => {}, warn: (m) => warnings.push(m) },
  transports: { logos: (e) => logosFromEnv(e), memory: () => new MemoryTransport() },
});
for (const w of warnings) process.stderr.write(`whisper: ${w}\n`);

const whisperDir = fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/, "");

// Let coding agents attach to this same identity over MCP (loopback + token). WHISPER_MCP=0 disables.
let mcp: TuiOptions["mcp"];
let mcpFile: string | undefined;
let closeMcp = async () => {};
if (env.WHISPER_MCP !== "0") {
  const listeners: Array<(n: number) => void> = [];
  // Keep the same port and token across restarts, so attached agents can reconnect.
  const endpointFile = join(profileDir(env), "mcp-endpoint.json");
  const saved = await readFile(endpointFile, "utf8").then((t) => JSON.parse(t) as { port: number; token: string }).catch(() => undefined);
  const token = saved?.token ?? toB64u(randomBytes(24));
  const serve = (port: number) => serveMcpHttp(agent, { token, port, onSessionChange: (n) => listeners.forEach((f) => f(n)) });
  const wanted = Number(env.WHISPER_MCP_PORT ?? saved?.port ?? 0);
  const h = await serve(wanted).catch(() => serve(0)); // port taken: fall back to a free one
  await writeFile(endpointFile, JSON.stringify({ port: h.port, token }), { mode: 0o600 });
  await chmod(endpointFile, 0o600);
  mcpFile = join(profileDir(env), "mcp.json");
  const config = { mcpServers: { whisper: { type: "http", url: h.url, headers: { Authorization: `Bearer ${token}` } } } };
  await writeFile(mcpFile, JSON.stringify(config, null, 2), { mode: 0o600 });
  await chmod(mcpFile, 0o600);
  mcp = {
    url: h.url,
    sessions: h.sessions,
    onChange: (f) => listeners.push(f),
    token,
    profile: env.WHISPER_PROFILE ?? "default",
    configFile: mcpFile,
    whisperDir,
  };
  closeMcp = () => h.close();
}

// The local A2A endpoint (Google's Agent2Agent protocol) for this identity. WHISPER_A2A=0 disables.
const a2a = env.WHISPER_A2A === "0" ? undefined : await serveA2A(agent, profileDir(env), { port: env.WHISPER_A2A_PORT ? Number(env.WHISPER_A2A_PORT) : undefined }).catch((e) => {
  process.stderr.write(`whisper: A2A endpoint not started: ${(e as Error).message}\n`);
  return undefined;
});

const supervised = env.WHISPER_TUI_SUPERVISED === "1";
const outcome = await runTui(agent, {
  mcp,
  a2a,
  historyFile: join(profileDir(env), "tui-history"),
  upgrade: env.WHISPER_UPGRADE_CHECK === "0" ? undefined : {
    dir: whisperDir,
    check: () => checkForUpdate(whisperDir),
    apply: (onLine) => applyUpdate(whisperDir, onLine),
    canRestart: supervised,
  },
});
if (mcpFile) await unlink(mcpFile).catch(() => {});
await closeMcp();
await a2a?.close();
await agent.stop();
// 75 asks the supervisor (bin.js) to start the freshly built TUI.
process.exit(outcome === "restart" && supervised ? 75 : 0);
