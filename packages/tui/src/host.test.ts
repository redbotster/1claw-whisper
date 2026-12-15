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

describe("whisper up (TeamHost)", () => {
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
      await until(async () => (await h.agent.contacts()).filter((c) => c.trust === "verified").length === 3);
    }
    // The lead opened the project with the team and tasks; all four agents ran in their worktrees.
    await until(() => [...laptop.agents.values(), ...desktop.agents.values()].every((h) => h.state === "done"));
    const board = await new Coordinator(desktop.agents.get("qa")!.agent).board("acme/kanban");
    expect(board.tasks.map((t) => t.title)).toEqual(["Store", "Server", "UI"]);
    expect(board.tasks[1]!.blockedBy).toHaveLength(1);
    expect(Object.values(board.project!.team!).map((m) => m.name).sort()).toEqual(["backend", "frontend", "lead", "qa"]);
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
});
