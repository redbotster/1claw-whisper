#!/usr/bin/env node
import { agentFromEnv } from "@1claw/whisper-sdk";
import { MemoryTransport } from "@1claw/whisper-transport-memory";
import { wakuFromEnv } from "@1claw/whisper-transport-waku";
import { runTui } from "./app.js";

const warnings: string[] = [];
process.stderr.write("whisper: connecting to Waku (status.prod fleet)…\n");
const agent = await agentFromEnv({
  logger: { debug: () => {}, warn: (m) => warnings.push(m) },
  transports: { waku: (e) => wakuFromEnv(e), memory: () => new MemoryTransport() },
});
for (const w of warnings) process.stderr.write(`whisper: ${w}\n`);
await runTui(agent);
await agent.stop();
process.exit(0);
