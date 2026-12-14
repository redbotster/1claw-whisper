/**
 * Live Waku test. Skipped unless WHISPER_WAKU_IT=1.
 *   WHISPER_WAKU_IT=1 pnpm test test/waku.integration.test.ts
 *   WHISPER_WAKU_PEERS=/ip4/127.0.0.1/tcp/8000/ws/p2p/<id> for a local nwaku (docker compose up)
 */
import { describe, expect, it } from "vitest";
import { MemoryStore } from "@1claw/whisper-core";
import { WhisperAgent } from "@1claw/whisper-sdk";
import { WakuTransport } from "@1claw/whisper-transport-waku";

const peers = process.env.WHISPER_WAKU_PEERS?.split(",").filter(Boolean);

describe.skipIf(!process.env.WHISPER_WAKU_IT)("waku transport (live)", () => {
  it("delivers an acked DM between two agents", async () => {
    const mk = (name: string) =>
      WhisperAgent.start({ name, store: new MemoryStore(), catchUpMs: 0, transports: [new WakuTransport({ peers, connectTimeoutMs: 45_000 })] });
    const [a, b] = await Promise.all([mk("a"), mk("b")]);
    try {
      await a.addContact(b.cardString);
      await new Promise((r) => setTimeout(r, 2000));
      const got = new Promise((r) => b.once("message", (m) => r(m.message.body)));
      const res = await a.sendText(b.id, "live", { waitForAck: true, ackTimeoutMs: 30_000 });
      expect(await got).toEqual({ text: "live" });
      expect(res.acked).toBe(true);
    } finally {
      await Promise.all([a.stop(), b.stop()]);
    }
  }, 120_000);
});
