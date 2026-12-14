/**
 * Interactive two-machine test over Waku.
 *   WHISPER_PROFILE=laptop WHISPER_NAME=laptop pnpm chat
 *
 * Commands:
 *   /card                  print your contact card (paste it on the other machine)
 *   /add <card> [alias]    add a contact
 *   /to <alias|id>         pick who plain lines go to
 *   /group <name> <alias...>   create a group and make it the target
 *   /g <group>             send plain lines to a group
 *   /who  /groups  /status  /quit
 *   anything else          sends to the current target (waits for a delivery receipt)
 */
import { createInterface } from "node:readline/promises";
import { agentFromEnv, type StoredMessage } from "@1claw/whisper-sdk";
import { WakuTransport } from "@1claw/whisper-transport-waku";
import { MemoryTransport } from "@1claw/whisper-transport-memory";

const env = process.env;
console.log("connecting to Waku (can take up to a minute)...");
const t0 = Date.now();
const agent = await agentFromEnv({
  logger: { debug: () => {}, warn: (m) => console.error(`! ${m}`) },
  transports: {
    waku: (e) => new WakuTransport({ peers: e.WHISPER_WAKU_PEERS?.split(",").filter(Boolean), connectTimeoutMs: 90_000 }),
    memory: () => new MemoryTransport(),
  },
});
console.log(`connected in ${((Date.now() - t0) / 1000).toFixed(1)}s as ${agent.identity.name}`);
console.log(`id:          ${agent.id}`);
console.log(`fingerprint: ${agent.fingerprint}`);
console.log(`\nyour card (paste into the other machine with /add):\n\n${agent.cardString}\n`);

let target: { kind: "dm" | "group"; ref: string } | undefined;
const name = async (id: string) => {
  const c = await agent.getContact(id);
  return c?.alias ?? c?.card.name ?? id.slice(0, 12);
};

const rl = createInterface({ input: process.stdin, output: process.stdout });
const print = (s: string) => {
  process.stdout.write(`\r\x1b[K${s}\n`);
  rl.prompt(true);
};

agent.on("message", async (s: StoredMessage) => {
  const m = s.message;
  const body = typeof (m.body as { text?: string })?.text === "string" ? (m.body as { text: string }).text : JSON.stringify(m.body);
  const latency = Date.now() - m.ts;
  const where = s.conversation.startsWith("group:") ? `[${(await agent.group(s.conversation.slice(6)))?.name}] ` : "";
  print(`<< ${where}${await name(m.from)} (${s.senderTrust}, ${latency} ms): ${body}`);
  await agent.markRead([m.id]);
});
agent.on("contact", (c) => print(`** contact: ${c.alias ?? c.card.name} (${c.card.meta?.framework ?? "?"})`));
agent.on("group", (g, change) => print(`** group ${change}: ${g.name} (${g.members.length} members, epoch ${g.epoch})`));
agent.on("error", (e) => env.WHISPER_DEBUG && print(`! ${e.message}`));

rl.setPrompt("> ");
rl.prompt();
for await (const line of rl) {
  const [cmd, ...args] = line.trim().split(/\s+/);
  try {
    if (!cmd) {
      // empty line
    } else if (cmd === "/quit") break;
    else if (cmd === "/card") print(agent.cardString);
    else if (cmd === "/status") print(JSON.stringify(agent.status(), null, 2));
    else if (cmd === "/add") {
      const c = await agent.addContact(args[0] ?? "", { alias: args[1] });
      target = { kind: "dm", ref: c.card.id };
      print(`added ${c.alias ?? c.card.name}, fingerprint ${(await import("@1claw/whisper-core")).fingerprint(c.card)}; now talking to them`);
    } else if (cmd === "/who") {
      for (const c of await agent.contacts()) print(`  ${c.alias ?? c.card.name}  ${c.trust}  ${c.card.id}`);
    } else if (cmd === "/to") {
      const c = await agent.resolveContact(args.join(" "));
      target = { kind: "dm", ref: c.card.id };
      print(`talking to ${c.alias ?? c.card.name}`);
    } else if (cmd === "/group") {
      const [gname, ...members] = args;
      const g = await agent.createGroup(gname ?? "group", members);
      target = { kind: "group", ref: g.id };
      print(`created group ${g.name} with ${g.members.length} members`);
    } else if (cmd === "/g") {
      const g = (await agent.groups()).find((x) => x.name === args[0] || x.id === args[0]);
      if (!g) throw new Error("no such group");
      target = { kind: "group", ref: g.id };
      print(`talking in ${g.name}`);
    } else if (cmd === "/groups") {
      for (const g of await agent.groups()) print(`  ${g.name}  epoch ${g.epoch}  ${g.members.map((m) => m.name).join(", ")}`);
    } else if (cmd.startsWith("/")) print("unknown command");
    else if (!target) print("no target yet: /add <card> or /to <alias>");
    else if (target.kind === "dm") {
      const sent = Date.now();
      const r = await agent.sendText(target.ref, line, { waitForAck: true, ackTimeoutMs: 30_000 });
      print(r.acked ? `   ✓ delivered (${Date.now() - sent} ms round trip)` : "   … no receipt within 30s (they may be offline; it will be fetched from Store when they reconnect)");
    } else {
      await agent.sendGroupText(target.ref, line);
      print("   ✓ sent to group");
    }
  } catch (e) {
    print(`! ${(e as Error).message}`);
  }
  rl.prompt();
}
rl.close();
await agent.stop();
process.exit(0);
