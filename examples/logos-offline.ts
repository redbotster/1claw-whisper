/**
 * The offline cases over the public Logos network, which keeps no history for us:
 *  0. alice DMs bob while he is offline: the DM is queued and delivered when he is back.
 *  1. bob is offline when alice creates a project and posts to it: when bob comes back he gets
 *     the key (redelivery) and the messages he missed (forwarded, signature-checked history).
 *  2. carol joins later and gets the earlier discussion.
 *   pnpm tsx examples/logos-offline.ts
 */
import { MemoryStore } from "@1claw/whisper-core";
import { WhisperAgent, type StoredMessage } from "@1claw/whisper-sdk";
import { LogosTransport } from "@1claw/whisper-transport-logos";

const t0 = Date.now();
const lap = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
const text = (s: StoredMessage) => (s.message.body as { text: string }).text;
const opts = { catchUpMs: 0, groupConfirmTimeoutMs: 8000, groupRedeliverMs: 3000 };
const mk = (name: string, store = new MemoryStore()) =>
  WhisperAgent.start({ name, store, transports: [new LogosTransport({ connectTimeoutMs: 45_000 })], ...opts });
const until = async (what: string, cond: () => Promise<boolean>, ms = 90_000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  lap(what);
};

const bobStore = new MemoryStore();
const [alice, bob0, carol] = await Promise.all([mk("alice"), mk("bob", bobStore), mk("carol")]);
for (const [x, y] of [[alice, bob0], [bob0, alice], [alice, carol], [carol, alice]] as const) await x.addContact(y.cardString);
lap("all connected; bob goes offline");
await bob0.stop();

const dm = await alice.sendText(bob0.id, "DM while you were out", { waitForAck: true, ackTimeoutMs: 4000 });
lap(`alice DMed offline bob: acked=${dm.acked ?? false} queued=${dm.queued ?? false}`);
const delivered = new Promise<{ afterMs: number; attempts: number }>((r) => alice.once("delivered", r));

const g = await alice.createGroup("acme/app", [bob0.id]);
await alice.sendGroupText(g.id, "board is up: T-1 is yours, bob");
await alice.sendGroupText(g.id, "ping me when the PR is open");
lap("alice created the project and posted twice while bob was offline (key not confirmed)");

const bob = await mk("bob", bobStore);
const backAt = Date.now();
lap("bob is back");
await until("bob got the DM sent while he was offline", async () => (await bob.messages({ conversation: `dm:${alice.id}` })).length === 1);
const d = await delivered;
lap(`alice saw the receipt: ${((Date.now() - backAt) / 1000).toFixed(1)} s after bob came back (${d.attempts} resend(s), ${(d.afterMs / 1000).toFixed(0)} s after sending)`);
await until("bob has the project key", async () => (await bob.groups()).length === 1);
await until("bob has both messages he missed", async () => (await bob.messages({ conversation: `group:${g.id}` })).length === 2);
console.log("   ", (await bob.messages({ conversation: `group:${g.id}` })).map((s) => `${text(s)} [via ${s.via === alice.id ? "alice" : s.via}, unread=${!s.read}]`));

await new Promise((r) => setTimeout(r, 1500));
const live = new Promise<StoredMessage>((r) => alice.once("message", r));
await bob.sendGroupText(g.id, "PR #1 is open");
lap(`live again: alice got "${text(await live)}"`);

await alice.addMembers(g.id, [carol.id]);
await until("carol joined and got the earlier discussion", async () => (await carol.messages({ conversation: `group:${g.id}` })).length === 3);
console.log("   ", (await carol.messages({ conversation: `group:${g.id}` })).map((s) => `${text(s)} [read=${s.read}]`));

await Promise.all([alice.stop(), bob.stop(), carol.stop()]);
lap("done");
process.exit(0);
