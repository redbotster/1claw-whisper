import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore, TransportHub } from "@1claw/whisper-core";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import {
  acceptInvite, briefFor, Coordinator, createInvite, formatCode, mergeQueue, parseCode, parseTeam, pickReviewer, resumeInvites, teamByName, WhisperAgent,
} from "./index.js";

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

const TEAM = `
project: acme/kanban
spec: SPEC.md
lead: lead
agents:
  lead:     { machine: laptop,  github: alice-gh, role: Architect, owns: [bin/, README.md] }
  backend:  { machine: laptop,  github: alice-gh, role: Store and API, owns: [src/] }
  frontend: { machine: desktop, github: bob-gh,   role: Browser UI, owns: [public/] }
  qa:       { machine: desktop, github: bob-gh,   role: QA and tests, owns: [test/], can: [review, create-task] }
tasks:
  - { id: store,  title: Store,  assignee: backend, files: [src/store.js], priority: high }
  - { id: server, title: Server, assignee: backend, dependsOn: [store] }
  - { id: ui,     title: UI,     assignee: frontend }
  - { id: tests,  title: Tests,  assignee: qa }
`;

async function team(bus = new MemoryBus(), opts: { presenceIntervalMs?: number } = {}) {
  const names = ["lead", "backend", "frontend", "qa"] as const;
  const agents: Record<string, WhisperAgent> = {};
  for (const n of names) {
    agents[n] = await WhisperAgent.start({ name: n, store: new MemoryStore(), transports: [new MemoryTransport(bus)], presenceIntervalMs: opts.presenceIntervalMs ?? 0 });
    running.push(agents[n]!);
  }
  for (const a of names) for (const b of names) if (a !== b) await agents[a]!.addContact(agents[b]!.cardString, { alias: b, trust: "verified" });
  const spec = parseTeam(TEAM);
  const c = Object.fromEntries(names.map((n) => [n, new Coordinator(agents[n]!)])) as Record<(typeof names)[number], Coordinator>;
  await c.lead.openProject({ repo: "acme/kanban", members: ["backend", "frontend", "qa"], team: teamByName(spec) });
  await until(async () => (await agents.qa!.groups()).length === 1 && (await agents.frontend!.groups()).length === 1 && (await agents.backend!.groups()).length === 1);
  await settle();
  return { agents, c, spec, id: (n: string) => agents[n]!.id };
}

describe("team file", () => {
  it("parses, validates and generates briefs", () => {
    const t = parseTeam(TEAM);
    expect(t.lead).toBe("lead");
    expect(Object.keys(t.agents)).toHaveLength(4);
    expect(t.tasks.find((x) => x.id === "server")?.dependsOn).toEqual(["store"]);
    const b = briefFor(t, "qa", { repo: "acme/kanban" });
    expect(b).toContain("You are **qa**: QA and tests");
    expect(b).toContain("whisper_wait_for");
    expect(b).toContain("**Bugs**");
    expect(b).not.toContain("Merging is yours");
    expect(briefFor(t, "lead", { repo: "acme/kanban" })).toContain("Merging is yours");
    expect(() => parseTeam("agents: { a: { machine: x } }\ntasks: [{ id: x, title: X, dependsOn: [y] }]")).toThrow(/no task "y"/);
    expect(() => parseTeam("agents: { a: { machine: x } }\ntasks: [{ id: x, title: X, dependsOn: [y] }, { id: y, title: Y, dependsOn: [x] }]")).toThrow(/cycle/);
    expect(() => parseTeam("agents: { a: { machine: x, can: [fly] } }")).toThrow(/unknown permission "fly"/);
    expect(() => parseTeam("agents: { a: { machine: x } }\ntasks: [{ id: x, title: X, notes: hi }]")).toThrow(/tasks.x: unknown key "notes"/);
    expect(() => parseTeam("agents: { a: {} }")).toThrow(/machine is required/);
  });
});

describe("roles, PRs and dependencies", () => {
  it("enforces ownership and permissions, routes reviews across accounts, orders merges", async () => {
    const { agents, c, id } = await team();
    // Only the lead (and roles with create-task) may create tasks.
    const store = await c.lead.createTask("acme/kanban", { title: "Store", assignee: "backend", files: ["src/store.js"] });
    const server = await c.lead.createTask("acme/kanban", { title: "Server", assignee: "backend", dependsOn: [store.taskId] });
    await expect(c.frontend.createTask("acme/kanban", { title: "nope" })).rejects.toThrow(/can't create tasks/);
    await c.qa.createTask("acme/kanban", { title: "Bug: 500 on empty title", assignee: "backend" });
    await until(async () => (await c.backend.board("acme/kanban")).tasks.length === 3);

    // Path ownership: qa can't claim src/, backend can.
    await expect(c.qa.claim("acme/kanban", { paths: ["src/server.js"] })).rejects.toThrow(/owned by backend/);
    expect((await c.backend.claim("acme/kanban", { paths: ["src/"], taskId: store.taskId })).claimed).toBe(true);

    let b = await c.backend.board("acme/kanban");
    expect(b.tasks.find((t) => t.taskId === server.taskId)?.blockedBy).toEqual([store.taskId]);

    // Reviewer routing: backend (alice-gh) → qa (bob-gh, review role); frontend (bob-gh) → lead.
    const r1 = await c.backend.prOpened("acme/kanban", { number: 1, taskId: store.taskId, title: "Store" });
    expect(r1.reviewerName).toBe("qa");
    const r2 = await c.backend.prOpened("acme/kanban", { number: 2, taskId: server.taskId, title: "Server" });
    expect(r2.reviewer).toBe(id("qa"));
    expect((await c.frontend.prOpened("acme/kanban", { number: 3, title: "UI" })).reviewerName).toBe("lead");
    await until(async () => (await c.lead.board("acme/kanban")).prs.length === 3);

    // No self-approval; frontend has no explicit review permission beyond the default, qa does.
    await expect(c.backend.review("acme/kanban", 1, "approved")).rejects.toThrow(/own PR/);
    await c.qa.review("acme/kanban", 2, "approved", "LGTM");
    await until(async () => (await c.lead.board("acme/kanban")).prs.find((p) => p.number === 2)?.state === "approved");
    // #2 is approved but waits for #1 (its task depends on the store task).
    let q = mergeQueue(await c.lead.board("acme/kanban"));
    expect(q.map((x) => x.pr.number)).toEqual([1, 3, 2]);
    expect(q.find((x) => x.pr.number === 2)?.waitingFor).toEqual(["#1 to merge first"]);
    await c.qa.review("acme/kanban", 1, "approved");
    await until(async () => (await c.lead.board("acme/kanban")).prs.find((p) => p.number === 1)?.state === "approved");
    expect(mergeQueue(await c.lead.board("acme/kanban"))[0]).toMatchObject({ ready: true });

    // Only roles with merge may merge.
    await expect(c.qa.prMerged("acme/kanban", 1)).rejects.toThrow(/can't merge/);
    await c.lead.prMerged("acme/kanban", 1, "abc1234");
    await until(async () => (await c.qa.board("acme/kanban")).prs.find((p) => p.number === 1)?.state === "merged");
    q = mergeQueue(await c.lead.board("acme/kanban"));
    expect(q.find((x) => x.pr.number === 2)).toMatchObject({ ready: true });

    // A forged merge from a member without the permission is ignored by everyone's board.
    await agents.frontend!.sendGroup((await agents.frontend!.groups())[0]!.id, "pr.merged", { number: 3 });
    await until(async () => (await c.lead.board("acme/kanban")).rejected.some((r) => r.type === "pr.merged"));
    expect((await c.lead.board("acme/kanban")).prs.find((p) => p.number === 3)?.state).toBe("open");

    // Reassignment by the lead.
    await c.lead.assignTask("acme/kanban", server.taskId, "qa", "backend is busy");
    await until(async () => (await c.qa.board("acme/kanban")).tasks.find((t) => t.taskId === server.taskId)?.assignee === id("qa"));
    b = await c.qa.board("acme/kanban");
    expect(pickReviewer(b, id("frontend"))).toBe(id("lead"));
  });
});

describe("waitFor", () => {
  it("wakes on what matters to this agent and skips the rest", async () => {
    const { c } = await team();
    const t0 = Date.now();
    const pending = c.qa.waitFor({ since: t0, timeoutMs: 3000 });
    await settle(30);
    await c.lead.createTask("acme/kanban", { title: "Not for qa", assignee: "backend" });
    await c.lead.createTask("acme/kanban", { title: "Tests", assignee: "qa" });
    const r = await pending;
    expect(r.events.map((e) => e.kind)).toEqual(["task_assigned"]);
    expect(r.events[0]!.summary).toContain("Tests");

    // Review requests and mentions; nothing is lost between calls.
    await c.backend.prOpened("acme/kanban", { number: 7, title: "Store" });
    await agents_send(c.frontend, "@qa can you look at the empty-title case?");
    await settle(150);
    const r2 = await c.qa.waitFor({ since: r.cursor, timeoutMs: 1000 });
    expect(r2.events.map((e) => e.kind).sort()).toEqual(["mention", "review_requested"]);

    // Times out quietly when nothing relevant happens.
    await c.lead.createTask("acme/kanban", { title: "Another for backend", assignee: "backend" });
    const r3 = await c.qa.waitFor({ since: r2.cursor, timeoutMs: 300 });
    expect(r3.events).toEqual([]);
  });
});

async function agents_send(c: Coordinator, text: string) {
  const g = (await c.agent.groups())[0]!;
  await c.agent.sendGroupText(g.id, text);
}

describe("presence", () => {
  it("shares status and activity with group members, without storing it", async () => {
    const { agents } = await team(new MemoryBus(), { presenceIntervalMs: 60_000 });
    await settle(100);
    await agents.backend!.setPresence({ status: "busy", activity: "writing src/store.js", taskId: "T-1" });
    await until(async () => (await agents.lead!.presence()).some((p) => p.agentId === agents.backend!.id && p.activity === "writing src/store.js"));
    const seen = (await agents.lead!.presence()).find((p) => p.agentId === agents.backend!.id)!;
    expect(seen).toMatchObject({ status: "busy", taskId: "T-1" });
    expect((await agents.lead!.messages()).some((m) => m.message.type === "sys.presence")).toBe(false);
  });
});

describe("invites", () => {
  it("formats and parses codes, tolerating case, dashes and look-alikes", () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 250]);
    const code = formatCode(bytes);
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(parseCode(code.toLowerCase().replace(/-/g, " "))).toEqual(bytes);
    expect(() => parseCode("1234")).toThrow(/16 characters/);
  });

  it("pairs two agents with a one-time code and hands over teammates' cards", async () => {
    const bus = new MemoryBus();
    const mk = async (name: string) => {
      const a = await WhisperAgent.start({ name, store: new MemoryStore(), transports: [new MemoryTransport(bus)], presenceIntervalMs: 0 });
      running.push(a);
      return a;
    };
    const [lead, backend, qa, frontend, mallory] = [await mk("lead"), await mk("backend"), await mk("qa"), await mk("frontend"), await mk("mallory")];
    const inv = await createInvite(lead, { label: "acme/kanban", share: [backend.card] });
    const got = await acceptInvite(qa, inv.code, { share: [frontend.card], retryMs: 50 });
    expect(got.peer.card.id).toBe(lead.id);
    expect(got.peer.trust).toBe("verified");
    expect(got.cards.map((c) => c.name)).toEqual(["lead", "backend"]);
    expect(got.label).toBe("acme/kanban");
    const j = await inv.joined;
    expect(j.cards.map((c) => c.name)).toEqual(["qa", "frontend"]);
    expect((await lead.getContact(qa.id))?.trust).toBe("verified");
    // Single use: a second joiner gets no answer.
    await expect(acceptInvite(mallory, inv.code, { timeoutMs: 400, retryMs: 50 })).rejects.toThrow(/no answer/);
    expect(await lead.getContact(mallory.id)).toBeUndefined();
  });

  it("keeps listening after the inviter restarts", async () => {
    const bus = new MemoryBus();
    const store = new MemoryStore();
    let lead = await WhisperAgent.start({ name: "lead", store, transports: [new MemoryTransport(bus)], presenceIntervalMs: 0 });
    const { code } = await createInvite(lead);
    await lead.stop();
    lead = await WhisperAgent.start({ name: "lead", store, transports: [new MemoryTransport(bus)], presenceIntervalMs: 0 });
    running.push(lead);
    expect(await resumeInvites(lead)).toBe(1);
    const qa = await WhisperAgent.start({ name: "qa", store: new MemoryStore(), transports: [new MemoryTransport(bus)], presenceIntervalMs: 0 });
    running.push(qa);
    expect((await acceptInvite(qa, code, { retryMs: 50, timeoutMs: 2000 })).peer.card.id).toBe(lead.id);
  });
});

describe("TransportHub", () => {
  it("lets agents in one process share a connection and still hear each other", async () => {
    const bus = new MemoryBus();
    let starts = 0;
    let stops = 0;
    const inner = new MemoryTransport(bus);
    const orig = { start: inner.start.bind(inner), stop: inner.stop.bind(inner) };
    inner.start = async () => { starts++; await orig.start(); };
    inner.stop = async () => { stops++; await orig.stop(); };
    const hub = new TransportHub(inner);
    const a = await WhisperAgent.start({ name: "a", store: new MemoryStore(), transports: [hub.view()], presenceIntervalMs: 0 });
    const b = await WhisperAgent.start({ name: "b", store: new MemoryStore(), transports: [hub.view()], presenceIntervalMs: 0 });
    const far = await WhisperAgent.start({ name: "far", store: new MemoryStore(), transports: [new MemoryTransport(bus)], presenceIntervalMs: 0 });
    running.push(far);
    expect(starts).toBe(1);
    for (const [x, y] of [[a, b], [b, a], [a, far], [far, a], [b, far], [far, b]] as const) await x.addContact(y.cardString);
    await a.sendText(b.id, "hi b");
    await far.sendText(b.id, "hi from far");
    await b.sendText(far.id, "hi far");
    await until(async () => (await b.messages({ direction: "in" })).length === 2 && (await far.messages({ direction: "in" })).length === 1);
    // Exactly once each, even though b may also hear a's message via the network echo.
    await settle(100);
    expect((await b.messages({ direction: "in" })).map((m) => (m.message.body as { text: string }).text).sort()).toEqual(["hi b", "hi from far"]);
    await a.stop();
    expect(stops).toBe(0);
    await b.stop();
    expect(stops).toBe(1);
  });
});
