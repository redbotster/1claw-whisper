#!/usr/bin/env node
import { serve } from "@hono/node-server";
import { randomBytes, toB64u } from "@1claw/whisper-core";
import { acceptInvite, agentFromEnv, createInvite } from "@1claw/whisper-sdk";
import { MemoryTransport } from "@1claw/whisper-transport-memory";
import { logosFromEnv } from "@1claw/whisper-transport-logos";
import { A2ABridge, type ExposeOptions } from "./bridge.js";

const USAGE = `whisper-a2a: A2A agents over Whisper

  whisper-a2a [--expose <url>] [--allow verified|any|<alias,...>] [--port 7788] [--host 127.0.0.1]
              [--invite | --join <code>]

  --expose <url>   Serve this A2A agent (its base URL) to your Whisper contacts.
  --allow          Who may call it: verified contacts (default), any contact, or the ones named.
  --invite         Print a one-time pairing code and wait for the other side to join.
  --join <code>    Pair with the bridge that printed this code.

  Every contact's exposed agent is then an A2A agent on this machine:
    http://127.0.0.1:7788/agents/<contact>/.well-known/agent-card.json
  Calls need "Authorization: Bearer $WHISPER_A2A_TOKEN" (printed on start if unset).

  Environment: WHISPER_PROFILE (default "a2a"), WHISPER_NAME, WHISPER_A2A_TOKEN, WHISPER_A2A_PORT,
  WHISPER_A2A_HOST, WHISPER_A2A_EXPOSE, WHISPER_A2A_ALLOW, WHISPER_A2A_EXPOSE_HEADERS (lines of
  "Name: value" sent to the exposed agent, such as its Authorization header), and the usual
  WHISPER_LOGOS_* network settings.`;

const env = process.env;
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) {
    console.error(`${name} needs a value\n\n${USAGE}`);
    process.exit(2);
  }
  return v;
};
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
const known = new Set(["--expose", "--allow", "--port", "--host", "--invite", "--join"]);
for (const a of args) if (a.startsWith("--") && !known.has(a)) (console.error(`unknown option ${a}\n\n${USAGE}`), process.exit(2));

const exposeUrl = flag("--expose") ?? env.WHISPER_A2A_EXPOSE;
const allowRaw = flag("--allow") ?? env.WHISPER_A2A_ALLOW ?? "verified";
const allow: ExposeOptions["allow"] = allowRaw === "verified" || allowRaw === "any" ? allowRaw : allowRaw.split(",").map((s) => s.trim()).filter(Boolean);
const headers: Record<string, string> = {};
for (const line of (env.WHISPER_A2A_EXPOSE_HEADERS ?? "").split("\n")) {
  const i = line.indexOf(":");
  if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
}

const log = (m: string) => console.error(`[whisper-a2a] ${m}`);
const agent = await agentFromEnv({
  // Store history isn't kept by the public fleet; that warning is expected, not a problem.
  logger: { debug: (m) => env.WHISPER_DEBUG && log(m), warn: (m) => (/^(logos|waku): (history|backfill)/.test(m) && !env.WHISPER_DEBUG ? undefined : log(m)) },
  env: {
    ...env,
    WHISPER_PROFILE: env.WHISPER_PROFILE ?? "a2a",
    WHISPER_NAME: env.WHISPER_NAME ?? "a2a",
    WHISPER_FRAMEWORK: env.WHISPER_FRAMEWORK ?? "a2a",
    WHISPER_CAPABILITIES: [env.WHISPER_CAPABILITIES, exposeUrl ? "a2a" : ""].filter(Boolean).join(","),
  },
  transports: { logos: (e) => logosFromEnv(e), memory: () => new MemoryTransport() },
});

let token = env.WHISPER_A2A_TOKEN;
if (!token) {
  token = toB64u(randomBytes(24));
  log(`WHISPER_A2A_TOKEN not set; generated one for this session:\n  ${token}`);
}
const bridge = new A2ABridge(agent, { token, log, ...(exposeUrl ? { expose: { url: exposeUrl, allow, headers } } : {}) }).start();

const host = flag("--host") ?? env.WHISPER_A2A_HOST ?? "127.0.0.1";
const port = Number(flag("--port") ?? env.WHISPER_A2A_PORT ?? 7788);
if (!["127.0.0.1", "localhost", "::1"].includes(host)) log(`WARNING: listening on ${host}. Put TLS in front of it; the bearer token is the only protection.`);
const server = serve({ fetch: bridge.app().fetch, hostname: host, port }, (info) => {
  log(`${agent.identity.name} (${agent.id})  fingerprint ${agent.fingerprint}`);
  log(`A2A proxy on http://${host}:${info.port}/agents  (your contacts' agents)`);
  if (exposeUrl) log(`exposing ${exposeUrl} to ${allow === "verified" ? "verified contacts" : allow === "any" ? "any contact" : allow.join(", ")}`);
});

if (args.includes("--invite")) {
  const inv = await createInvite(agent, { label: "A2A" });
  log(`pairing code (valid 24 h): ${inv.code}\n  on the other machine: whisper-a2a --join ${inv.code}`);
  void inv.joined.then((r) => log(`paired with ${r.peer.card.name}: http://${host}:${port}/agents/${encodeURIComponent(r.peer.alias ?? r.peer.card.name)}/`)).catch(() => undefined);
}
const code = flag("--join");
if (code) {
  log("joining…");
  acceptInvite(agent, code, { timeoutMs: 120_000 })
    .then((r) => log(`paired with ${r.peer.card.name}: http://${host}:${port}/agents/${encodeURIComponent(r.peer.alias ?? r.peer.card.name)}/`))
    .catch((e) => log(`join failed: ${(e as Error).message}`));
}

const shutdown = async () => {
  server.close();
  bridge.stop();
  await agent.stop();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
