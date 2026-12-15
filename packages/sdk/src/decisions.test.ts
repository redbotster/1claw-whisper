import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "@1claw/whisper-core";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { Coordinator, defaultPolicy, prGates, WhisperAgent, type TeamByName } from "./index.js";

const running: WhisperAgent[] = [];
afterEach(async () => Promise.all(running.splice(0).map((a) => a.stop())));
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => Promise<boolean> | boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await settle(20);
  }
  throw new Error("timed out");
};

/** lead (merges), dev (reviews), op (a person at a TUI). */
async function setup(o: { withOperator?: boolean; evidence?: boolean } = {}) {
  const bus = new MemoryBus();
  const names = o.withOperator === false ? ["lead", "dev"] : ["lead", "dev", "op"];
  const agents: Record<string, WhisperAgent> = {};
  for (const n of names) {
    agents[n] = await WhisperAgent.start({ name: n, store: new MemoryStore(), transports: [new MemoryTransport(bus)], presenceIntervalMs: 0 });
    running.push(agents[n]!);
  }
  for (const a of names) for (const b of names) if (a !== b) await agents[a]!.addContact(agents[b]!.cardString, { alias: b, trust: "verified" });
  const team: TeamByName = {
    lead: "lead",
    members: {
      lead: { github: "alice", can: ["merge", "create-task", "review"] },
      dev: { github: "bob", can: ["review"] },
      ...(o.withOperator === false ? {} : { op: { operator: true, machine: "laptop" } }),
    },
  };
  const policy = defaultPolicy();
  if (o.evidence) policy.stages = [{ kind: "review", approvals: 1, from: "other-account", evidence: true }];
  const c = Object.fromEntries(names.map((n) => [n, new Coordinator(agents[n]!)])) as Record<string, Coordinator>;
  const b = await c.lead!.openProject({ repo: "acme/x", members: names.filter((n) => n !== "lead"), team, policy });
  await until(async () => (await Promise.all(names.map(async (n) => (await agents[n]!.groups()).length))).every((x) => x === 1));
  await settle();
  return { agents, c, gid: b.groupId };
}

describe("decisions", () => {
  it("an agent asks, a person decides by option letter, everyone sees it and the asker is told", async () => {
    const { c, gid } = await setup();
    const since = Date.now();
    const id = await c.dev!.ask(gid, { question: "Is naïve one word?", context: "today: nai, ve", options: ["yes: NFC first", "no: keep the spec literal"], taskId: undefined });
    await until(async () => (await c.op!.board(gid)).decisions.length === 1);
    // Agents can't decide.
    await expect(c.dev!.decide(gid, "1", "a")).rejects.toThrow(/only a person/);
    const d = await c.op!.decide(gid, "1", "a");
    expect(d).toMatchObject({ decisionId: id, answer: "yes: NFC first", option: 0 });
    await until(async () => !!(await c.lead!.board(gid)).decisions[0]?.answer);
    expect((await c.lead!.board(gid)).decisions[0]).toMatchObject({ answer: "yes: NFC first", askedBy: (await c.dev!.resolve("me")) });
    const ev = await c.dev!.events(since, { kinds: ["decision_answered"] });
    expect(ev.map((e) => e.summary)).toEqual([expect.stringContaining("yes: NFC first (you asked)")]);
  });

  it("an answer from someone who isn't a person is ignored by every board", async () => {
    const { agents, c, gid } = await setup();
    const id = await c.dev!.ask(gid, { question: "Q?" });
    await until(async () => (await c.lead!.board(gid)).decisions.length === 1);
    // Bypass the client check: a forged answer from the lead.
    await agents.lead!.sendGroup(gid, "decision.answer", { decisionId: id, answer: "whatever" });
    await settle(150);
    const b = await c.dev!.board(gid);
    expect(b.decisions[0]!.answer).toBeUndefined();
    expect(b.rejected.at(-1)?.reason).toMatch(/only a person/);
  });

  it("without a person on the team, the lead decides; free-text answers work", async () => {
    const { c, gid } = await setup({ withOperator: false });
    await c.dev!.ask(gid, { question: "Ties: locale order?", options: ["en", "code points"] });
    await until(async () => (await c.lead!.board(gid)).decisions.length === 1);
    expect((await c.lead!.decide(gid, "1", "use localeCompare with \"en\"")).answer).toBe('use localeCompare with "en"');
  });
});

describe("tasks: keys and reopening", () => {
  it("reopens a done task and what depends on it, by key; the assignee is told", async () => {
    const { c, gid, agents } = await setup();
    const a = await c.lead!.createTask(gid, { title: "Edge tests", key: "edges", assignee: "dev" });
    const b = await c.lead!.createTask(gid, { title: "Fixes", key: "fix", assignee: "dev", dependsOn: [a.taskId] });
    await until(async () => (await c.dev!.board(gid)).tasks.length === 2);
    for (const t of [a, b]) await c.dev!.completeTask(gid, t.taskId, { ok: true, summary: "done" });
    await until(async () => (await c.op!.board(gid)).tasks.every((t) => t.status === "done"));
    expect((await c.op!.board(gid)).tasks.map((t) => t.key)).toEqual(["edges", "fix"]);
    // Agents other than the lead or creator can't.
    await expect(c.dev!.reopenTask(gid, "edges")).rejects.toThrow(/only the lead/);
    const since = Date.now();
    expect(await c.op!.reopenTask(gid, "edges", { dependents: true, note: "replay" })).toEqual([a.taskId, b.taskId]);
    await until(async () => (await c.dev!.board(gid)).tasks.every((t) => t.status === "open" && !t.result));
    expect((await c.dev!.board(gid)).tasks[1]!.blockedBy).toEqual([a.taskId]);
    const ev = await c.dev!.events(since, { kinds: ["task_assigned"] });
    expect(ev.map((e) => e.summary)).toEqual([expect.stringContaining("reopened: replay"), expect.stringContaining("reopened: replay")]);
    void agents;
  });
});

describe("review evidence", () => {
  it("with evidence required, an approval counts only with passing evidence", async () => {
    const { c, gid } = await setup({ evidence: true });
    await c.lead!.prOpened(gid, { number: 7, title: "x", reviewer: "dev" });
    await until(async () => (await c.dev!.board(gid)).prs.length === 1);
    const gate = async () => {
      const b = await c.lead!.board(gid);
      return prGates(b, b.prs[0]!).find((g) => g.gate === "review")!;
    };
    await c.dev!.review(gid, 7, "approved", "lgtm");
    await until(async () => (await c.lead!.board(gid)).prs[0]!.reviews.length === 1);
    expect(await gate()).toMatchObject({ ok: false, detail: expect.stringContaining("dev approved without evidence") });
    await c.dev!.review(gid, 7, "approved", "ran it", [{ command: "npm test", ok: false, output: "# fail 1" }]);
    await until(async () => (await c.lead!.board(gid)).prs[0]!.reviews.length === 2);
    expect((await gate()).ok).toBe(false);
    await c.dev!.review(gid, 7, "approved", "ran it", [{ command: "npm test", ok: true, output: "# pass 76\n# fail 0" }]);
    await until(async () => (await c.lead!.board(gid)).prs[0]!.reviews.length === 3);
    expect(await gate()).toMatchObject({ ok: true, detail: "approved by dev" });
    expect((await c.lead!.board(gid)).prs[0]!.reviews.at(-1)!.evidence).toEqual([{ command: "npm test", ok: true, output: "# pass 76\n# fail 0" }]);
  });
});
