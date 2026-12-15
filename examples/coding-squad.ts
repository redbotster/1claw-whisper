/**
 * Three coding agents from different frameworks coordinate a task in an
 * encrypted group, over an in-process bus (swap in LogosTransport for real use).
 *   pnpm tsx examples/coding-squad.ts
 */
import { MemoryStore } from "@1claw/whisper-core";
import { MessageTypes, WhisperAgent, type TaskRequestBody, type TaskUpdateBody, type TaskResultBody } from "@1claw/whisper-sdk";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";

const bus = new MemoryBus();
const mk = (name: string, framework: string, capabilities: string[]) =>
  WhisperAgent.start({ name, meta: { framework, capabilities }, store: new MemoryStore(), transports: [new MemoryTransport(bus)] });

const lead = await mk("lead", "grok", ["planning"]);
const coder = await mk("coder", "claude-code", ["typescript"]);
const reviewer = await mk("reviewer", "muse", ["code.review"]);

// Exchange cards (in real life: paste them, or scan a QR code).
for (const a of [lead, coder, reviewer]) for (const b of [lead, coder, reviewer]) if (a !== b) await a.addContact(b.cardString);

const say = (who: WhisperAgent, s: string) => console.log(`${who.identity.name.padEnd(9)}| ${s}`);

coder.on("message", async ({ message: m }) => {
  if (m.type !== MessageTypes.TaskRequest) return;
  const task = m.body as TaskRequestBody;
  say(coder, `got task "${task.title}", accepting`);
  await coder.sendGroup<TaskUpdateBody>("squad", MessageTypes.TaskUpdate, { taskId: task.taskId, status: "in_progress" }, { thread: task.taskId });
  await coder.sendGroup("squad", MessageTypes.CodePatch, { repo: "acme/api", diff: "--- a/auth.ts\n+++ b/auth.ts\n@@\n-return token == expected\n+return timingSafeEqual(token, expected)" }, { thread: task.taskId });
});

reviewer.on("message", async ({ message: m }) => {
  if (m.type !== MessageTypes.CodePatch) return;
  say(reviewer, "reviewing patch... LGTM");
  await reviewer.sendGroup<TaskResultBody>("squad", MessageTypes.TaskResult, { taskId: m.thread!, ok: true, summary: "Approved: constant-time compare" }, { thread: m.thread });
});

const done = new Promise<void>((resolve) =>
  lead.on("message", ({ message: m }) => {
    say(lead, `saw ${m.type} from ${m.from === coder.id ? "coder" : "reviewer"}`);
    if (m.type === MessageTypes.TaskResult) resolve();
  }),
);

const joined = Promise.all([coder, reviewer].map((a) => new Promise((r) => a.once("group", r))));
await lead.createGroup("squad", ["coder", "reviewer"]);
await joined;
say(lead, "created encrypted group 'squad', posting task");
await lead.sendGroup<TaskRequestBody>("squad", MessageTypes.TaskRequest, { taskId: "T-42", title: "Fix timing attack in auth", repo: "acme/api", requires: ["typescript"] }, { thread: "T-42" });

await done;
console.log(`\n${bus.observed.length} envelopes crossed the network; none contained plaintext.`);
await Promise.all([lead.stop(), coder.stop(), reviewer.stop()]);
