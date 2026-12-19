import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { Coordinator, parseTeam } from "@1claw/whisper-sdk";
import { PassThrough } from "node:stream";
import { TeamHost } from "./host.js";
import { runTui } from "./app.js";

const TEAM = parseTeam(`
lead: lead
agents:
  lead:     { machine: laptop,  github: a, owns: [README.md] }
  backend:  { machine: laptop,  github: a, owns: [src/] }
  frontend: { machine: desktop, github: b, owns: [public/] }
  qa:       { machine: desktop, github: b, owns: [test/], can: [review, create-task] }
tasks:
  - { id: store, title: Store, assignee: backend }
  - { id: server, title: Server, assignee: backend, dependsOn: [store] }
  - { id: ui, title: UI, assignee: frontend }
`);

function repo() {
  const root = mkdtempSync(join(tmpdir(), "whisper-host-"));
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const seed = join(root, "seed");
  execFileSync("git", ["clone", "-q", origin, seed], { stdio: "pipe" });
  writeFileSync(join(seed, "README.md"), "hi\n");
  execFileSync("git", ["-C", seed, "add", "."]);
  execFileSync("git", ["-C", seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  execFileSync("git", ["-C", seed, "push", "-q", "origin", "HEAD:main"]);
  const clone = (name: string) => {
    const d = join(root, name);
    execFileSync("git", ["clone", "-q", origin, d], { stdio: "pipe" });
    return d;
  };
  return { root, clone };
}

// A stand-in for Claude Code: prints a little stream-json and exits successfully.
const fakeAgent = {
  bin: process.execPath,
  args: ({ mcpConfig }: { brief: string; mcpConfig: string }) => [
    "-e",
    `const fs=require("fs");const c=JSON.parse(fs.readFileSync(${JSON.stringify(mcpConfig)},"utf8"));
     console.log(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"hello from "+process.cwd().split("/").pop()},{type:"tool_use",name:"mcp__whisper__whisper_board",input:{project:"x"}}]}}));
     console.log(JSON.stringify({type:"result",subtype:"success",url:c.mcpServers.whisper.url}));`,
  ],
};

const hosts: TeamHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.stop();
});
const until = async (f: () => Promise<boolean> | boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out");
};

describe("whisp up (TeamHost)", () => {
  it("pairs two machines by code, opens the project with tasks, and starts every agent in its own worktree", async () => {
    const bus = new MemoryBus();
    const { root, clone } = repo();
    const env = { WHISPER_HOME: join(root, "home") };
    const transport = () => new MemoryTransport(bus);
    const laptop = new TeamHost({ repoDir: clone("laptop"), slug: "acme/kanban", team: TEAM, machine: "laptop", env, transport, agentCommand: fakeAgent });
    hosts.push(laptop);
    const codes: string[] = [];
    laptop.on("invite", (i) => codes.push(i.code));
    await laptop.start();
    expect(codes).toHaveLength(1);
    // Nobody starts before the whole team is known.
    expect([...laptop.agents.values()].map((h) => h.state)).toEqual(["waiting", "waiting"]);

    const desktopEnv = { WHISPER_HOME: join(root, "home2") };
    const desktop = new TeamHost({ repoDir: clone("desktop"), slug: "acme/kanban", team: TEAM, machine: "desktop", env: desktopEnv, transport, agentCommand: fakeAgent, joinCode: codes[0] });
    hosts.push(desktop);
    await desktop.start();

    // Everyone knows everyone by name, verified.
    for (const h of [...laptop.agents.values(), ...desktop.agents.values()]) {
      await until(async () => (await h.agent.contacts()).filter((c) => c.trust === "verified" && TEAM.agents[c.alias ?? ""]).length === 3);
    }
    // The lead opened the project with the team and tasks; all four agents ran in their worktrees.
    await until(() => [...laptop.agents.values(), ...desktop.agents.values()].every((h) => h.state === "done"));
    const board = await new Coordinator(desktop.agents.get("qa")!.agent).board("acme/kanban");
    expect(board.tasks.map((t) => t.title)).toEqual(["Store", "Server", "UI"]);
    expect(board.tasks[1]!.blockedBy).toHaveLength(1);
    expect(Object.values(board.project!.team!).map((m) => m.name).sort()).toEqual(["backend", "frontend", "lead", "op-desktop", "op-laptop", "qa"]);
    expect(Object.values(board.project!.team!).filter((m) => m.operator).every((m) => m.can?.length === 0)).toBe(true);
    const fe = desktop.agents.get("frontend")!;
    expect(fe.lines.some((l) => l.includes("hello from frontend"))).toBe(true);
    expect(existsSync(join(fe.worktree, "README.md"))).toBe(true);
    // Worktrees and logs are kept out of git status.
    expect(readFileSync(join(root, "desktop", ".git", "info", "exclude"), "utf8")).toContain(".whisper/work/");
    expect(execFileSync("git", ["-C", join(root, "desktop"), "status", "--porcelain"]).toString().trim()).toBe("");
    // Roster: everyone, with machines.
    const roster = await laptop.roster();
    expect(roster.map((r) => `${r.name}@${r.machine}${r.local ? "*" : ""}`)).toEqual(["lead@laptop*", "backend@laptop*", "frontend@desktop", "qa@desktop"]);
  }, 30_000);

  it("a computer that first ran as another machine gets its own operator; a paired one introduces it later", async () => {
    const bus = new MemoryBus();
    const { root, clone } = repo();
    const transport = () => new MemoryTransport(bus);
    const team = parseTeam("lead: lib\nagents:\n  lib: { machine: laptop }\n  cli: { machine: desktop }\ntasks: []\n");
    const mk = (dir: string, machine: string, home: string, joinCode?: string) =>
      new TeamHost({ repoDir: join(root, dir), slug: "acme/slots", team, machine, env: { WHISPER_HOME: join(root, home) }, transport, agentCommand: fakeAgent, worktrees: false, joinCode });
    clone("l");
    clone("d");
    // The desktop computer runs as the laptop by mistake first: its operator is named op-laptop.
    const mistake = mk("d", "laptop", "home-d");
    await mistake.start();
    await mistake.stop();

    const laptop = mk("l", "laptop", "home-l");
    hosts.push(laptop);
    const codes: string[] = [];
    laptop.on("invite", (i) => codes.push(i.code));
    await laptop.start();
    const desktop = mk("d", "desktop", "home-d", codes[0]);
    hosts.push(desktop);
    const logs: string[] = [];
    desktop.on("log", (t) => logs.push(t));
    await desktop.start();
    expect(desktop.operator!.identity.name).toBe("op-desktop");
    expect(logs.join("\n")).toMatch(/operator was op-laptop .* the person here is op-desktop now/);
    expect(logs.join("\n")).toMatch(/identities from when it ran as another machine: (lib, operator|operator, lib)\. .*rm -rf /);
    const members = async () => Object.values((await laptop.board())?.project?.team ?? {}).map((m) => m.name).sort();
    await until(async () => (await members()).join() === "cli,lib,op-desktop,op-laptop");
    // Nobody on the laptop knows the desktop's old operator.
    const lead = laptop.agents.get("lib")!.agent;
    expect((await lead.contacts()).filter((c) => c.alias === "op-laptop").map((c) => c.card.id)).toEqual([laptop.operator!.id]);

    // A desktop that paired before its operator was known: the laptop forgets op-desktop, which leaves the board.
    const opDesktop = desktop.operator!.id;
    const g = (await laptop.projectGroup(lead))!;
    await lead.removeMembers(g.id, [opDesktop]);
    for (const a of [lead, laptop.operator!]) await a.removeContact(opDesktop);
    await desktop.stop();
    hosts.splice(hosts.indexOf(desktop), 1);
    // Restarted, with no new pairing, the desktop hands its operator over and the lead adds it back.
    const again = mk("d", "desktop", "home-d");
    hosts.push(again);
    await again.start();
    expect(again.operator!.id).toBe(opDesktop);
    await until(async () => (await lead.getContact(opDesktop))?.trust === "verified");
    await until(async () => (await lead.groups()).find((x) => x.id === g.id)?.members.some((m) => m.id === opDesktop) ?? false);
  }, 40_000);

  it("keeps identities and contacts across restarts, and needs no second pairing", async () => {
    const bus = new MemoryBus();
    const { root, clone } = repo();
    const env = { WHISPER_HOME: join(root, "home") };
    const transport = () => new MemoryTransport(bus);
    const dir = clone("solo");
    const solo = parseTeam("lead: a\nagents:\n  a: { machine: m }\n  b: { machine: m }\ntasks: [{ id: x, title: X, assignee: b }]");
    let h = new TeamHost({ repoDir: dir, slug: "acme/solo", team: solo, machine: "m", env, transport, agentCommand: fakeAgent });
    await h.start();
    const ids = [...h.agents.values()].map((x) => x.agent.id);
    await until(() => [...h.agents.values()].every((x) => x.state === "done"));
    await h.stop();
    h = new TeamHost({ repoDir: dir, slug: "acme/solo", team: solo, machine: "m", env, transport, agentCommand: fakeAgent });
    hosts.push(h);
    const invites: string[] = [];
    h.on("invite", (i) => invites.push(i.code));
    await h.start();
    expect([...h.agents.values()].map((x) => x.agent.id)).toEqual(ids);
    expect(invites).toEqual([]);
    expect((await new Coordinator(h.agents.get("a")!.agent).board("acme/solo")).tasks).toHaveLength(1); // not recreated
    // Tasks added to team.yml later are created on the next start, after their dependencies.
    await h.stop();
    hosts.pop();
    const more = parseTeam("lead: a\nagents:\n  a: { machine: m }\n  b: { machine: m }\ntasks: [{ id: x, title: X, assignee: b }, { id: z, title: Z, assignee: b, dependsOn: [y] }, { id: y, title: Y, assignee: a, dependsOn: [x] }]");
    h = new TeamHost({ repoDir: dir, slug: "acme/solo", team: more, machine: "m", env, transport, agentCommand: fakeAgent });
    hosts.push(h);
    await h.start();
    const tasks = (await new Coordinator(h.agents.get("a")!.agent).board("acme/solo")).tasks;
    expect(tasks.map((t) => t.title)).toEqual(["X", "Y", "Z"]);
    expect(tasks[2]!.dependsOn).toEqual([tasks[1]!.taskId]);
    expect(tasks[1]!.dependsOn).toEqual([tasks[0]!.taskId]);
  }, 30_000);

  it("TUI host mode shows the team, each agent's output, and cycles views", async () => {
    const bus = new MemoryBus();
    const { root, clone } = repo();
    const solo = parseTeam("lead: a\nagents:\n  a: { machine: m, role: Lead }\n  b: { machine: m }\n  c: { machine: other }\ntasks: [{ id: x, title: Build X, assignee: b }]");
    const h = new TeamHost({ repoDir: clone("t"), slug: "acme/tui", team: solo, machine: "m", env: { WHISPER_HOME: join(root, "home") }, transport: () => new MemoryTransport(bus), agentCommand: fakeAgent });
    hosts.push(h);
    await h.start();
    const stdin = Object.assign(new PassThrough(), { isTTY: false, setRawMode: () => {} }) as unknown as NodeJS.ReadStream;
    let screen = "";
    const stdout = Object.assign(new PassThrough(), { columns: 140, rows: 30, write: (d: string) => ((screen = d), true) }) as unknown as NodeJS.WriteStream;
    const plain = () => screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    const tui = runTui(h.primary.agent, { host: h, stdin, stdout });
    await until(() => plain().includes("TEAM acme/tui"));
    expect(plain()).toContain("AGENTS");
    expect(plain()).toMatch(/c\s+other\s+not seen/); // the remote agent
    await until(() => plain().includes("Pair other: run there")); // the invite command
    const key = (name: string, str?: string) => stdin.emit("keypress", str, { name });
    key("tab");
    await until(() => plain().includes("DECRYPTED"));
    key("tab");
    await until(() => plain().includes("PROJECT BOARD"));
    for (const ch of "/quit") key(ch, ch);
    key("return");
    expect(await tui).toBe("quit");
  }, 30_000);

  it("runs agents under the policy: guard, settings, signed worktrees, and a human's approval from the other machine", async () => {
    const bus = new MemoryBus();
    const { root, clone } = repo();
    const team = parseTeam(`
lead: lead
agents:
  lead: { machine: laptop, github: a }
  dev:  { machine: laptop, github: a, owns: [src/] }
  qa:   { machine: desktop, github: b }
tasks: [{ id: x, title: X, assignee: dev }]
policy:
  branches: { name: "agent/{agent}/{task}" }
  commits: { sign: ssh, signingKey: per-agent }
  stages: [{ review: { approvals: 1 } }, { human: { machines: [desktop] } }]
`);
    const seen: string[] = [];
    const agentCommand = { bin: fakeAgent.bin, args: (o: { brief: string; mcpConfig: string; settings?: string }) => (seen.push(o.settings ?? "none"), fakeAgent.args(o)) };
    const transport = () => new MemoryTransport(bus);
    const laptopDir = clone("laptop");
    for (const d of [laptopDir]) execFileSync("git", ["-C", d, "config", "user.email", "t@example.com"]);
    const laptop = new TeamHost({ repoDir: laptopDir, slug: "acme/guarded", team, machine: "laptop", env: { WHISPER_HOME: join(root, "home") }, transport, agentCommand, registerKeys: false });
    hosts.push(laptop);
    const codes: string[] = [];
    laptop.on("invite", (i) => codes.push(i.code));
    await laptop.start();
    const desktop = new TeamHost({ repoDir: clone("desktop"), slug: "acme/guarded", team, machine: "desktop", env: { WHISPER_HOME: join(root, "home2") }, transport, agentCommand, registerKeys: false, joinCode: codes[0] });
    hosts.push(desktop);
    await desktop.start();
    await until(() => [...laptop.agents.values(), ...desktop.agents.values()].every((h) => h.state === "done"));

    // Every agent started with its own guarded settings, and its worktree signs commits.
    expect(seen).toHaveLength(3);
    for (const h of [...laptop.agents.values(), ...desktop.agents.values()]) {
      expect(seen).toContain(h.files!.settings);
      expect(JSON.parse(readFileSync(h.files!.settings, "utf8")).hooks.PreToolUse[0].hooks[0].command).toContain("guard.js");
      expect(execFileSync("git", ["-C", h.worktree, "config", "--get", "commit.gpgsign"]).toString().trim()).toBe("true");
    }
    expect(laptop.issues).toEqual([]);
    const devState = JSON.parse(readFileSync(laptop.agents.get("dev")!.files!.state, "utf8"));
    expect(devState).toMatchObject({ agent: "dev", canMerge: false, branchHint: "agent/dev/<taskId>", sign: "ssh" });

    // The policy is on the board; a PR from dev, approved by qa, waits for a human on the desktop.
    const dev = new Coordinator(laptop.agents.get("dev")!.agent);
    const qa = new Coordinator(desktop.agents.get("qa")!.agent);
    await until(async () => !!(await qa.board("acme/guarded")).project?.policy);
    await dev.prOpened("acme/guarded", { number: 5, title: "X" });
    await until(async () => (await qa.board("acme/guarded")).prs.length === 1);
    await qa.review("acme/guarded", 5, "approved");
    await until(async () => (await desktop.pendingApprovals()).length === 1);
    expect(await laptop.pendingApprovals()).toHaveLength(1);
    await expect(laptop.approve(5, true)).resolves.toBeDefined(); // laptop's human: recorded, but doesn't count (desktop only)
    const lead = () => JSON.parse(readFileSync(laptop.agents.get("lead")!.files!.state, "utf8"));
    await until(async () => (await laptop.board())!.prs[0]!.stages.length === 1);
    await until(() => /a human's approval/.test(lead().waiting["5"] ?? ""));
    expect(lead().ready).toEqual([]);
    const gates = await desktop.approve(5, true, "ship it");
    expect(gates.every((g) => g.ok)).toBe(true);
    await until(() => lead().ready.includes(5));
    expect(await desktop.pendingApprovals()).toEqual([]);
  }, 40_000);
});

describe("A2A agents in whisp up (a2a: in team.yml)", () => {
  it("serves one machine's A2A agent to the team; machines paired before it was added learn it", async () => {
    const { startEchoAgent } = await import("../../a2a/src/echo.fixture.js");
    const { a2aSend, bridgeFor } = await import("@1claw/whisper-a2a");
    const stops: Array<() => unknown> = [];
    const url = await startEchoAgent(stops);
    const bus = new MemoryBus();
    const { root, clone } = repo();
    const transport = () => new MemoryTransport(bus);
    const yaml = "lead: lead\nagents:\n  lead: { machine: laptop }\n  dev: { machine: desktop }\ntasks: []\n";
    const before = parseTeam(yaml);
    const after = parseTeam(`${yaml}a2a:\n  echo: { machine: desktop, url: "${url}/a2a", description: Repeats what you say }\n`);
    expect(after.a2a?.echo).toMatchObject({ machine: "desktop", allow: "team" });
    const mk = (machine: string, team: typeof before, joinCode?: string) =>
      new TeamHost({ repoDir: join(root, machine), slug: "acme/a2a", team, machine, env: { WHISPER_HOME: join(root, `home-${machine}`) }, transport, agentCommand: fakeAgent, worktrees: false, joinCode });
    clone("laptop");
    clone("desktop");

    // Pair first, without the A2A agent.
    let laptop = mk("laptop", before);
    const codes: string[] = [];
    laptop.on("invite", (i) => codes.push(i.code));
    await laptop.start();
    let desktop = mk("desktop", before, codes[0]);
    await desktop.start();
    const lead = () => laptop.agents.get("lead")!.agent;
    await until(async () => (await lead().contacts()).some((c) => c.alias === "dev"));
    await desktop.stop();
    await laptop.stop();

    // Add it to team.yml and restart both: no new pairing, the desktop tells the laptop about it.
    laptop = mk("laptop", after);
    desktop = mk("desktop", after);
    hosts.push(laptop, desktop);
    const logs: string[] = [];
    desktop.on("log", (t) => logs.push(t));
    await laptop.start();
    await desktop.start();
    expect(desktop.services.get("echo")).toBeDefined();
    await until(async () => (await lead().contacts()).some((c) => c.alias === "echo" && c.trust === "verified"));

    const r = await a2aSend(bridgeFor(lead()), "echo", { text: "hi from the laptop" });
    expect(r).toMatchObject({ state: "completed", artifacts: ["reply: echo: hi from the laptop"] });
    expect(desktop.services.get("echo")!.calls).toBeGreaterThan(0);
    expect(desktop.services.get("echo")!.last?.by).toBe("lead");
    expect(logs.some((l) => /A2A lead → echo/.test(l))).toBe(true);

    // Only the team: an outsider that pairs with echo is still refused.
    const { WhisperAgent } = await import("@1claw/whisper-sdk");
    const { MemoryStore } = await import("@1claw/whisper-core");
    const outsider = await WhisperAgent.start({ name: "outsider", store: new MemoryStore(), transports: [new MemoryTransport(bus)] });
    stops.push(() => outsider.stop());
    const echoAgent = desktop.services.get("echo")!.agent;
    await outsider.addContact(echoAgent.cardString, { trust: "verified" });
    await echoAgent.addContact(outsider.cardString, { trust: "verified" });
    await expect(a2aSend(bridgeFor(outsider), "echo", { text: "let me in" })).rejects.toThrow(/403|not allowed/);
    for (const f of stops.reverse()) await f();
  }, 40_000);

  it("rejects bad a2a: entries", () => {
    const base = "lead: a\nagents:\n  a: { machine: m }\n  b: { machine: n }\n";
    expect(() => parseTeam(`${base}a2a:\n  a: { machine: m, url: "http://x" }\n`)).toThrow(/already an agent/);
    expect(() => parseTeam(`${base}a2a:\n  s: { url: "http://x" }\n`)).toThrow(/machine is required/);
    expect(() => parseTeam(`${base}a2a:\n  s: { machine: z, url: "http://x" }\n`)).toThrow(/runs none/);
    expect(() => parseTeam(`${base}a2a:\n  s: { machine: m, url: "ftp://x" }\n`)).toThrow(/http/);
    expect(() => parseTeam(`${base}a2a:\n  s: { machine: m, url: "http://x", token: abc }\n`)).toThrow(/unknown key/);
    expect(parseTeam("lead: a\nagents:\n  a: { machine: m }\na2a:\n  s: http://localhost:1\n").a2a?.s).toMatchObject({ machine: "m", url: "http://localhost:1", allow: "team" });
  });
});
