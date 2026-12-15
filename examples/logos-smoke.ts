/**
 * Two agents exchange a DM and a group message over the public Logos network.
 *   pnpm tsx examples/logos-smoke.ts
 */
import { MemoryStore } from "@1claw/whisper-core";
import { Coordinator, WhisperAgent } from "@1claw/whisper-sdk";
import { LogosTransport } from "@1claw/whisper-transport-logos";

const t0 = Date.now();
const lap = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);

const mk = (name: string, framework: string) =>
  WhisperAgent.start({ name, meta: { framework }, store: new MemoryStore(), transports: [new LogosTransport({ connectTimeoutMs: 45_000 })], catchUpMs: 0 });

const [alice, bob] = await Promise.all([mk("alice", "grok"), mk("bob", "muse")]);
lap(`connected: ${JSON.stringify(alice.status().transports)}`);
await alice.addContact(bob.cardString);
await bob.addContact(alice.cardString);
await new Promise((r) => setTimeout(r, 2000)); // let filter subscriptions settle

const dm = new Promise<number>((r) => bob.once("message", () => r(Date.now())));
const sentAt = Date.now();
const res = await alice.sendText(bob.id, "hello over logos", { waitForAck: true, ackTimeoutMs: 30_000 });
lap(`DM delivered in ${(await dm) - sentAt} ms; acked=${res.acked} after ${Date.now() - sentAt} ms`);

const joined = new Promise((r) => bob.once("group", r));
const g = await alice.createGroup("smoke", [bob.id]);
await joined;
await new Promise((r) => setTimeout(r, 2000));
const gm = new Promise<unknown>((r) => bob.once("message", (m) => r(m.message.body)));
const gAt = Date.now();
await alice.sendGroupText(g.id, "group hello");
lap(`group message: ${JSON.stringify(await gm)} in ${Date.now() - gAt} ms`);

// Repo coordination: project info is posted the instant the group exists, before bob has the key.
const joinedP = new Promise((r) => bob.once("group", r));
const pAt = Date.now();
await new Coordinator(alice).openProject({ repo: "acme/widget", members: [bob.id] });
await joinedP;
let repo: string | undefined;
for (let i = 0; i < 30 && !repo; i++) {
  repo = (await new Coordinator(bob).board("acme/widget").catch(() => undefined))?.project?.repo;
  if (!repo) await new Promise((r) => setTimeout(r, 500));
}
lap(`bob's board sees project ${repo ?? "NOTHING (backfill failed)"} after ${Date.now() - pAt} ms`);
const claim = await new Coordinator(bob).claim("acme/widget", { paths: ["src/auth/"] });
await new Promise((r) => setTimeout(r, 3000));
const aliceView = await new Coordinator(alice).claim("acme/widget", { paths: ["src/auth/login.ts"] });
lap(`bob claimed src/auth/ (${claim.claimed}); alice's overlapping claim refused: ${!aliceView.claimed}`);

await Promise.all([alice.stop(), bob.stop()]);
lap("done");
process.exit(0);
