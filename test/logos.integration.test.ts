/**
 * Live Logos test. Skipped unless WHISPER_LOGOS_IT=1.
 *   WHISPER_LOGOS_IT=1 pnpm test test/logos.integration.test.ts
 *   Uses the WHISPER_LOGOS_* settings, so it also runs against your own node (see the README).
 */
import { describe, expect, it } from "vitest";
import { MemoryStore } from "@1claw/whisper-core";
import { WhisperAgent } from "@1claw/whisper-sdk";
import { logosFromEnv } from "@1claw/whisper-transport-logos";


describe.skipIf(!(process.env.WHISPER_LOGOS_IT ?? process.env.WHISPER_WAKU_IT))("logos transport (live)", () => {
  it("delivers an acked DM between two agents", async () => {
    const mk = (name: string) =>
      WhisperAgent.start({ name, store: new MemoryStore(), catchUpMs: 0, transports: [logosFromEnv(process.env, { connectTimeoutMs: 45_000 })] });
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
