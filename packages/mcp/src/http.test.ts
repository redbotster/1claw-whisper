import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MemoryStore } from "@1claw/whisper-core";
import { MemoryTransport } from "@1claw/whisper-transport-memory";
import { WhisperAgent } from "@1claw/whisper-sdk";
import { serveMcpHttp, type McpHttpHandle } from "./http.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

describe("MCP over HTTP", () => {
  it("lets a client attach to a running agent, with a token", async () => {
    const agent = await WhisperAgent.start({ name: "host", store: new MemoryStore(), transports: [new MemoryTransport()] });
    cleanup.push(() => agent.stop());
    const counts: number[] = [];
    const h: McpHttpHandle = await serveMcpHttp(agent, { token: "t".repeat(24), onSessionChange: (n) => counts.push(n) });
    cleanup.push(() => h.close());

    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(h.url), { requestInit: { headers: { authorization: `Bearer ${"t".repeat(24)}` } } }));
    cleanup.push(() => client.close());
    const r = (await client.callTool({ name: "whisper_whoami", arguments: {} })) as { content: Array<{ text: string }> };
    expect(JSON.parse(r.content[0]!.text).id).toBe(agent.id);
    expect(counts).toContain(1);

    const bad = await fetch(h.url, { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: "{}" });
    expect(bad.status).toBe(401);
  });
});
