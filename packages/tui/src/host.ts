import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createWriteStream, type WriteStream } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { TransportHub, type ContactCard, type Transport } from "@1claw/whisper-core";
import {
  acceptInvite, agentFromEnv, agentsOn, briefFor, Coordinator, createInvite, Emitter, machinesOf, resumeInvites, teamByName,
  type GroupInfo, type PresenceEntry, type TeamSpec, type WhisperAgent,
} from "@1claw/whisper-sdk";
import { wakuFromEnv } from "@1claw/whisper-transport-waku";
import { serveStableMcp, type StableEndpoint } from "./endpoint.js";

const run = promisify(execFile);

export type AgentState = "waiting" | "starting" | "running" | "done" | "failed" | "stopped";

export interface HostedAgent {
  name: string;
  agent: WhisperAgent;
  mcp: StableEndpoint;
  worktree: string;
  state: AgentState;
  /** Recent output, newest last. */
  lines: string[];
  proc?: ChildProcess;
  restarts: number;
  logFile?: string;
  startedAt?: number;
  /** Why it is waiting, failed or stopped. */
  why?: string;
}

export interface RosterEntry {
  name: string;
  machine: string;
  local: boolean;
  lead: boolean;
  /** Local agents: process state. */
  state?: AgentState;
  status?: PresenceEntry["status"];
  activity?: string;
  /** Last heartbeat. */
  at?: number;
}

export interface HostOptions {
  repoDir: string;
  slug: string;
  team: TeamSpec;
  machine: string;
  env?: Record<string, string | undefined>;
  /** The shared network transport. Default: Waku from the environment. */
  transport?: () => Transport;
  /** Pair with the lead's machine using its invite code. */
  joinCode?: string;
  /** The coding agent command. Default: claude (Claude Code, headless). */
  agentCommand?: { bin: string; args: (o: { brief: string; mcpConfig: string }) => string[] };
  /** Start agents automatically once their project is ready. Default true. */
  autoStart?: boolean;
  /** Per-agent working trees (git worktrees under .whisper/work/). Default true. */
  worktrees?: boolean;
}

type HostEvents = {
  log: [string, "info" | "good" | "warn" | "bad"];
  change: [];
  /** An invite code for another machine to pair with. */
  invite: [{ machine: string; code: string; command: string }];
};

const MAX_LINES = 300;
const MAX_RESTARTS = 2;

/**
 * Runs one machine's share of a team (from .whisper/team.yml): one Whisper identity per agent, all over a
 * single shared network connection, each with its own MCP endpoint and git worktree. It pairs with the
 * other machines by invite code, opens the project and creates the tasks (on the lead's machine), and
 * starts a headless coding agent per identity once the project is ready.
 */
export class TeamHost extends Emitter<HostEvents> {
  readonly agents = new Map<string, HostedAgent>();
  readonly local: string[];
  private hub?: TransportHub;
  private stopping = false;
  private ensuring?: Promise<void>;
  readonly invites = new Map<string, string>();

  constructor(readonly o: HostOptions) {
    super();
    this.local = agentsOn(o.team, o.machine);
    if (!this.local.length) throw new Error(`no agents in the team run on machine "${o.machine}" (machines: ${machinesOf(o.team).join(", ")})`);
  }

  get team() {
    return this.o.team;
  }
  get hasLead() {
    return this.local.includes(this.o.team.lead);
  }
  /** The agent that speaks for this machine when pairing: the lead if it's here, else the first. */
  get primary(): HostedAgent {
    return this.agents.get(this.hasLead ? this.o.team.lead : this.local[0]!)!;
  }
  private log(text: string, level: HostEvents["log"][1] = "info") {
    this.emit("log", text, level);
  }
  private changed() {
    this.emit("change");
  }
  profileOf(name: string) {
    return `${this.o.slug.replace(/[^A-Za-z0-9._-]/g, "_")}.${name}`;
  }

  async start(): Promise<void> {
    const env = { ...process.env, ...this.o.env };
    const inner = this.o.transport?.() ?? wakuFromEnv(env);
    this.hub = new TransportHub(inner);
    const home = env.WHISPER_HOME ?? join(homedir(), ".whisper");
    if (this.o.worktrees !== false) await this.prepareGit();

    for (const name of this.local) {
      const profile = this.profileOf(name);
      const agent = await agentFromEnv({
        env: { ...env, WHISPER_HOME: home, WHISPER_PROFILE: profile, WHISPER_NAME: name, WHISPER_FRAMEWORK: "claude-code", WHISPER_TRANSPORTS: "hub" },
        transports: { hub: () => this.hub!.view() },
        // Store-history misses are routine on the public fleet; a fresh store key is expected on first run.
        logger: { debug: () => {}, warn: (m) => (/^waku: (history|backfill)|WHISPER_PASSPHRASE/.test(m) ? undefined : this.log(`${name}: ${m}`, "warn")) },
      });
      await resumeInvites(agent);
      const mcp = await serveStableMcp(agent, join(home, profile));
      const worktree = this.o.worktrees === false ? this.o.repoDir : join(this.o.repoDir, ".whisper", "work", name);
      const h: HostedAgent = { name, agent, mcp, worktree, state: "waiting", lines: [], restarts: 0, why: "waiting for the project" };
      this.agents.set(name, h);
      agent.on("group", (g) => void this.onGroup(h, g));
      agent.on("presence", () => this.changed());
      agent.on("invite", (e) => void this.onPaired(e.cards, `${e.peer.card.name} joined with an invite code`));
      if (this.o.worktrees !== false) await this.ensureWorktree(h);
    }
    // Teammates on this machine know each other.
    for (const a of this.agents.values()) for (const b of this.agents.values()) if (a !== b) await this.trust(a.agent, b.agent.card);
    this.log(`${this.local.join(", ")} ready on ${this.o.machine} (one shared ${inner.name} connection)`, "good");

    await this.pair();
    await this.ensureProject();
    for (const h of this.agents.values()) await this.maybeStart(h);
    this.changed();
  }

  // ---------------------------------------------------------------- git

  private async git(args: string[], cwd = this.o.repoDir) {
    return (await run("git", args, { cwd })).stdout.trim();
  }

  private baseRef?: string;
  private async prepareGit() {
    await this.git(["fetch", "-q", "origin"]).catch((e) => this.log(`git fetch failed: ${(e as Error).message.split("\n")[0]}`, "warn"));
    this.baseRef = await this.git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => "origin/main");
    // Keep the agents' worktrees and logs out of the humans' git status.
    const common = await this.git(["rev-parse", "--git-common-dir"]);
    const exclude = join(this.o.repoDir, common, "info", "exclude");
    const cur = await readFile(exclude, "utf8").catch(() => "");
    const add = [".whisper/work/", ".whisper/logs/"].filter((l) => !cur.split("\n").includes(l));
    if (add.length) {
      await mkdir(join(this.o.repoDir, common, "info"), { recursive: true });
      await appendFile(exclude, `${cur && !cur.endsWith("\n") ? "\n" : ""}# whisper up\n${add.join("\n")}\n`);
    }
  }

  private async ensureWorktree(h: HostedAgent) {
    if (existsSync(join(h.worktree, ".git"))) return;
    await mkdir(join(this.o.repoDir, ".whisper", "work"), { recursive: true });
    await this.git(["worktree", "prune"]).catch(() => {});
    await this.git(["worktree", "add", "-q", "--detach", h.worktree, this.baseRef ?? "origin/main"]);
    this.log(`${h.name}: own worktree at ${relative(this.o.repoDir, h.worktree)}`);
  }

  // ---------------------------------------------------------------- pairing

  private async trust(a: WhisperAgent, card: ContactCard) {
    if (card.id === a.id) return;
    const existing = (await a.contacts()).find((c) => c.alias === card.name && c.card.id !== card.id);
    if (existing) {
      this.log(`${a.identity.name}: refusing "${card.name}" (${card.id.slice(0, 12)}…): that name already belongs to ${existing.card.id.slice(0, 12)}…`, "bad");
      return;
    }
    await a.addContact(card, { alias: card.name, trust: "verified" });
  }

  /** Remote team members this machine doesn't know yet. */
  private async unknownRemotes(): Promise<string[]> {
    const contacts = await this.primary.agent.contacts();
    return Object.keys(this.o.team.agents).filter((n) => !this.local.includes(n) && !contacts.some((c) => c.alias === n));
  }

  private async onPaired(cards: ContactCard[], how: string) {
    const remote = cards.filter((c) => this.o.team.agents[c.name] && !this.local.includes(c.name));
    const ignored = cards.filter((c) => !remote.includes(c));
    for (const h of this.agents.values()) for (const c of remote) await this.trust(h.agent, c);
    this.log(`${how}: ${remote.map((c) => c.name).join(", ") || "no team members"}${ignored.length ? ` (ignored: ${ignored.map((c) => c.name).join(", ")})` : ""}`, "good");
    await this.ensureProject();
    this.changed();
  }

  /** Lead's machine: one invite code per other machine. Other machines: join with the code, or wait for it. */
  async pair() {
    const missing = await this.unknownRemotes();
    if (!missing.length) return;
    if (this.hasLead) {
      const machines = [...new Set(missing.map((n) => this.o.team.agents[n]!.machine))];
      for (const m of machines) await this.makeInvite(m);
    } else if (this.o.joinCode) {
      await this.join(this.o.joinCode);
    } else {
      const leadMachine = this.o.team.agents[this.o.team.lead]!.machine;
      this.log(`Not paired yet. On ${leadMachine} (the lead's machine) run \`whisper up\`: it prints a code. Then type /join <code> here.`, "warn");
    }
  }

  async makeInvite(machine: string): Promise<string> {
    const share = [...this.agents.values()].map((h) => h.agent.card);
    // Also hand over remote teammates we already know, so a later machine learns everyone.
    for (const c of await this.primary.agent.contacts()) if (this.o.team.agents[c.alias ?? ""] && c.trust === "verified" && !share.some((x) => x.id === c.card.id)) share.push(c.card);
    const inv = await createInvite(this.primary.agent, { label: `${this.o.slug} @${machine}`, share });
    this.invites.set(machine, inv.code);
    const command = `whisper up --repo ${this.o.slug} --machine ${machine} --join ${inv.code}`;
    this.emit("invite", { machine, code: inv.code, command });
    this.log(`Pair ${machine}: run there  ${command}`, "good");
    this.changed();
    return inv.code;
  }

  async join(code: string) {
    this.log(`pairing with code ${code}…`);
    const share = [...this.agents.values()].filter((h) => h !== this.primary).map((h) => h.agent.card);
    const r = await acceptInvite(this.primary.agent, code, { share, timeoutMs: 10 * 60_000 });
    await this.onPaired(r.cards, `paired with ${r.peer.card.name}${r.label ? ` (${r.label})` : ""}`);
  }

  /** Members of the project group (sent by the lead) become contacts here too, so names resolve. */
  private async onGroup(h: HostedAgent, g: GroupInfo) {
    if (g.name !== this.o.slug) return;
    const full = await h.agent.group(g.id);
    const leadContact = (await h.agent.contacts()).find((c) => c.alias === this.o.team.lead);
    const fromLead = this.local.includes(this.o.team.lead) || (leadContact && full?.members.some((m) => m.id === leadContact.card.id && m.admin));
    if (fromLead) {
      for (const m of g.members) {
        if (m.id === h.agent.id || !this.o.team.agents[m.name] || this.local.includes(m.name)) continue;
        const card = (await h.agent.groupMemberCards(g.id)).find((c) => c.id === m.id);
        if (card) await this.trust(h.agent, card);
      }
    }
    await this.maybeStart(h);
    this.changed();
  }

  // ---------------------------------------------------------------- project

  private async projectGroup(agent: WhisperAgent): Promise<GroupInfo | undefined> {
    return (await agent.groups()).find((g) => g.name === this.o.slug);
  }

  /** Lead's machine: open the project and create the tasks once every team member is known; add late joiners. */
  ensureProject(): Promise<void> {
    this.ensuring = (this.ensuring ?? Promise.resolve()).then(() => this.ensureProjectNow()).catch((e) => this.log(`project setup failed: ${(e as Error).message}`, "bad"));
    return this.ensuring;
  }

  private async ensureProjectNow() {
    if (!this.hasLead) return;
    const lead = this.agents.get(this.o.team.lead)!;
    const coord = new Coordinator(lead.agent);
    const others = Object.keys(this.o.team.agents).filter((n) => n !== this.o.team.lead);
    const contacts = await lead.agent.contacts();
    const known = others.filter((n) => contacts.some((c) => c.alias === n));
    const g = await this.projectGroup(lead.agent);
    if (!g) {
      const missing = others.filter((n) => !known.includes(n));
      if (missing.length) {
        this.log(`project opens once everyone is paired: waiting for ${missing.join(", ")}`);
        return;
      }
      await coord.openProject({ repo: this.o.slug, members: others, team: teamByName(this.o.team), conventions: this.o.team.conventions });
      const ids = new Map<string, string>();
      for (const t of this.o.team.tasks) {
        const r = await coord.createTask(this.o.slug, {
          title: t.title, description: t.description, assignee: t.assignee, files: t.files, priority: t.priority,
          dependsOn: (t.dependsOn ?? []).map((d) => ids.get(d)!).filter(Boolean),
        });
        ids.set(t.id, r.taskId);
      }
      this.log(`project ${this.o.slug} opened: ${others.length + 1} agents, ${this.o.team.tasks.length} tasks`, "good");
      return;
    }
    const memberIds = new Set(g.members.map((m) => m.id));
    const add = known.filter((n) => !memberIds.has(contacts.find((c) => c.alias === n)!.card.id));
    if (add.length) {
      await lead.agent.addMembers(g.id, add);
      this.log(`added ${add.join(", ")} to the project`, "good");
    }
    const board = await coord.board(g.id);
    const want = teamByName(this.o.team);
    const have = Object.fromEntries(Object.values(board.project?.team ?? {}).map((m) => [m.name, m]));
    const differs = Object.keys(want.members).length !== Object.keys(have).length || Object.entries(want.members).some(([n, m]) => JSON.stringify({ ...m, name: n }) !== JSON.stringify(have[n] && { role: have[n].role, machine: have[n].machine, github: have[n].github, owns: have[n].owns, can: have[n].can, name: n }));
    if (differs && known.length === others.length) {
      await coord.setTeam(g.id, want);
      this.log("team roles updated from team.yml", "good");
    }
  }

  // ---------------------------------------------------------------- coding agents

  private async maybeStart(h: HostedAgent) {
    if (this.stopping || this.o.autoStart === false || h.state !== "waiting") return;
    if (!(await this.projectGroup(h.agent))) return;
    await this.startAgent(h.name);
  }

  async startAgent(name: string, resume = false) {
    const h = this.agents.get(name);
    if (!h) throw new Error(`no local agent "${name}" (here: ${this.local.join(", ")})`);
    if (h.proc) throw new Error(`${name} is already running`);
    if (!(await this.projectGroup(h.agent))) throw new Error(`${name} isn't in the project yet`);
    const env = { ...process.env, ...this.o.env };
    let brief = briefFor(this.o.team, name, { repo: this.o.slug });
    if (resume || h.restarts > 0) brief += "\n\nYou were restarted. Resume: re-read whisper_board and git/PR state before doing anything again.";
    const logDir = join(this.o.repoDir, ".whisper", "logs");
    await mkdir(logDir, { recursive: true });
    h.logFile = join(logDir, `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
    const cmd = this.o.agentCommand ?? {
      bin: env.WHISPER_AGENT_BIN ?? "claude",
      args: ({ brief, mcpConfig }) => ["-p", brief, "--mcp-config", mcpConfig, "--strict-mcp-config", "--dangerously-skip-permissions", "--output-format", "stream-json", "--verbose"],
    };
    const proc = spawn(cmd.bin, cmd.args({ brief, mcpConfig: h.mcp.configFile }), { cwd: h.worktree, env, stdio: ["ignore", "pipe", "pipe"] });
    const log: WriteStream = createWriteStream(h.logFile, { flags: "a" });
    h.proc = proc;
    h.state = "running";
    h.startedAt = Date.now();
    h.why = undefined;
    this.line(h, `started ${cmd.bin} in ${relative(this.o.repoDir, h.worktree) || "."}${h.restarts ? ` (restart ${h.restarts})` : ""}`);
    this.changed();
    let ok = false;
    let buf = "";
    proc.stdout!.on("data", (d: Buffer) => {
      log.write(d);
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (this.onAgentLine(h, l)) ok = true;
      }
    });
    proc.stderr!.on("data", (d: Buffer) => {
      for (const l of d.toString().split("\n")) if (l.trim()) this.line(h, `! ${l.trim()}`);
    });
    proc.on("error", (e) => {
      this.line(h, `could not start ${cmd.bin}: ${e.message}`);
      h.why = (e as NodeJS.ErrnoException).code === "ENOENT" ? `${cmd.bin} not found: install Claude Code (npm i -g @anthropic-ai/claude-code) and sign in` : e.message;
    });
    proc.on("close", (code) => {
      log.end();
      h.proc = undefined;
      if (h.state === "stopped") return this.changed();
      if (ok || code === 0) {
        h.state = "done";
        void h.agent.setPresence({ status: "online", activity: "finished", taskId: "" });
        this.line(h, "finished");
      } else if (!this.stopping && h.restarts < MAX_RESTARTS && !h.why?.includes("not found")) {
        h.restarts++;
        h.state = "starting";
        this.line(h, `exited (${code}); restarting in 10 s`);
        setTimeout(() => {
          h.state = "waiting";
          void this.startAgent(name, true).catch((e) => this.line(h, `restart failed: ${(e as Error).message}`));
        }, 10_000).unref?.();
      } else {
        h.state = "failed";
        h.why ??= `exited with code ${code}`;
        this.line(h, `failed: ${h.why}`);
      }
      this.changed();
    });
  }

  /** Parses one line of Claude Code stream-json. Returns true for a successful final result. */
  private onAgentLine(h: HostedAgent, l: string): boolean {
    let e: { type?: string; subtype?: string; is_error?: boolean; message?: { content?: Array<Record<string, unknown>> } };
    try {
      e = JSON.parse(l);
    } catch {
      if (l.trim()) this.line(h, l.trim());
      return false;
    }
    if (e.type === "assistant") {
      for (const c of e.message?.content ?? []) {
        if (c.type === "text" && typeof c.text === "string" && c.text.trim()) this.line(h, `💬 ${c.text.trim().replace(/\s+/g, " ")}`);
        if (c.type === "tool_use") {
          const tool = String(c.name).replace(/^mcp__whisper__/, "");
          const input = (c.input ?? {}) as Record<string, unknown>;
          const short = tool === "Bash" ? `$ ${String(input.command ?? "").split("\n")[0]}` : ["Edit", "Write", "Read", "MultiEdit"].includes(tool) ? `${tool} ${relative(h.worktree, String(input.file_path ?? ""))}` : `${tool} ${JSON.stringify(input).slice(0, 100)}`;
          this.line(h, `→ ${short}`);
          // Show what it's doing to the team, unless it said so itself.
          if (tool === "Edit" || tool === "Write" || tool === "MultiEdit") void h.agent.setPresence({ status: "busy", activity: `editing ${relative(h.worktree, String(input.file_path ?? ""))}` });
          else if (tool === "Bash" && /^(gh|git push|npm|pnpm|node --test|npx)\b/.test(String(input.command ?? ""))) void h.agent.setPresence({ status: "busy", activity: `running ${String(input.command).split("\n")[0]!.slice(0, 60)}` });
        }
      }
    }
    if (e.type === "result") {
      this.line(h, `== ${e.subtype ?? "done"} ==`);
      return e.subtype === "success" && !e.is_error;
    }
    return false;
  }

  private line(h: HostedAgent, text: string) {
    h.lines.push(text.slice(0, 500));
    if (h.lines.length > MAX_LINES) h.lines.splice(0, h.lines.length - MAX_LINES);
    this.changed();
  }

  async stopAgent(name: string) {
    const h = this.agents.get(name);
    if (!h) throw new Error(`no local agent "${name}"`);
    if (!h.proc) return;
    h.state = "stopped";
    h.why = "stopped from the TUI";
    h.proc.kill("SIGTERM");
    setTimeout(() => h.proc?.kill("SIGKILL"), 5000).unref?.();
    await h.agent.setPresence({ status: "away", activity: "stopped" });
  }

  async restartAgent(name: string) {
    const h = this.agents.get(name);
    if (!h) throw new Error(`no local agent "${name}"`);
    if (h.proc) {
      await this.stopAgent(name);
      await new Promise<void>((r) => h.proc?.once("close", () => r()) ?? r());
    }
    h.state = "waiting";
    h.restarts = 0;
    await this.startAgent(name, true);
  }

  /** Everyone on the team, with process state for local agents and heartbeats for all. */
  async roster(): Promise<RosterEntry[]> {
    const p = this.primary.agent;
    const g = await this.projectGroup(p);
    const pres = g ? await p.presence(g.id) : [];
    const contacts = await p.contacts();
    return Object.entries(this.o.team.agents).map(([name, a]) => {
      const local = this.agents.get(name);
      const id = local?.agent.id ?? contacts.find((c) => c.alias === name)?.card.id;
      const pe = local ? { ...local.agent.currentPresence, at: Date.now() } : pres.find((x) => x.agentId === id);
      return { name, machine: a.machine, local: !!local, lead: name === this.o.team.lead, state: local?.state, status: pe?.status, activity: pe?.activity, at: pe?.at };
    });
  }

  async stop() {
    this.stopping = true;
    for (const h of this.agents.values()) if (h.proc) await this.stopAgent(h.name).catch(() => {});
    for (const h of this.agents.values()) {
      await h.mcp.close().catch(() => {});
      await h.agent.stop().catch(() => {});
    }
  }
}

/** Remembers which machine name this computer plays, per repo. */
export async function rememberedMachine(home: string, slug: string): Promise<string | undefined> {
  const f = join(home, "machines.json");
  return (JSON.parse(await readFile(f, "utf8").catch(() => "{}")) as Record<string, string>)[slug];
}
export async function rememberMachine(home: string, slug: string, machine: string) {
  const f = join(home, "machines.json");
  const cur = JSON.parse(await readFile(f, "utf8").catch(() => "{}")) as Record<string, string>;
  cur[slug] = machine;
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(f, JSON.stringify(cur, null, 2), { mode: 0o600 });
}
