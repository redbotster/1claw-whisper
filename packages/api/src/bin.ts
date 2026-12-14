#!/usr/bin/env node
import { serve } from "@hono/node-server";
import { randomBytes, toB64u } from "@1claw/whisper-core";
import { agentFromEnv } from "@1claw/whisper-sdk";
import { MemoryTransport } from "@1claw/whisper-transport-memory";
import { WakuTransport } from "@1claw/whisper-transport-waku";
import { createApi } from "./app.js";

const env = process.env;
const log = { debug: (m: string) => env.WHISPER_DEBUG && console.error(`[whisper] ${m}`), warn: (m: string) => console.error(`[whisper] ${m}`) };

const agent = await agentFromEnv({
  logger: log,
  transports: {
    waku: (e) => new WakuTransport({ peers: e.WHISPER_WAKU_PEERS?.split(",").filter(Boolean) }),
    memory: () => new MemoryTransport(),
  },
});

let token = env.WHISPER_API_TOKEN;
if (!token) {
  token = toB64u(randomBytes(24));
  console.error(`[whisper] WHISPER_API_TOKEN not set; generated one for this session:\n  ${token}`);
}

const host = env.WHISPER_API_HOST ?? "127.0.0.1";
const port = Number(env.WHISPER_API_PORT ?? 7777);
if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
  console.error(`[whisper] WARNING: API bound to ${host}. Put TLS in front of it; the bearer token is the only protection.`);
}

const server = serve({ fetch: createApi(agent, { token }).fetch, hostname: host, port }, (info) => {
  console.error(`[whisper] ${agent.identity.name} (${agent.id})`);
  console.error(`[whisper] API on http://${host}:${info.port}  fingerprint ${agent.fingerprint}`);
});

const shutdown = async () => {
  server.close();
  await agent.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
