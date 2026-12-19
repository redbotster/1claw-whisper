import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createWriteStream, type WriteStream } from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { decodeCard, encodeCard, TransportHub, type ContactCard, type Transport } from "@1claw/whisper-core";
import { bridgeFor, type A2ABridge, type A2ACall } from "@1claw/whisper-a2a";
import {
  a2aOn, acceptInvite, agentFromEnv, agentsOn, boardGeneration, boardKey, briefFor, confirmMethods, Coordinator, createInvite, Emitter, machinesOf, mergeQueue, operatorName, parseTeam, policyHash, resumeInvites, teamByName,
  type Board, type BoardDecision, type BoardPr, type GroupInfo, type HumanAction, type HumanProof, type PasskeyKey, type PresenceEntry, type StoredMessage, type TeamA2ASpec, type TeamByName, type TeamSpec, type WhisperAgent,
} from "@1claw/whisper-sdk";
import { agentFiles, claudeSettings, ensureSigningKey, guardStateFor, registerSigningKey, setupWorktreeGit, signingWorks, withQueue, writeJsonAtomic, type AgentFiles } from "./guardrails.js";
import type { GuardState } from "./guard.js";
import { logosFromEnv } from "@1claw/whisper-transport-logos";
import { serveStableMcp, type StableEndpoint } from "./endpoint.js";
import { runSummary, summaryKey } from "./summary.js";
import { ConfirmServer, type ConfirmView } from "./confirm.js";
import { OneClaw, ONECLAW_ENV, oneClawConfig } from "./oneclaw.js";
import { clashMessage, computerId, SlotGuard } from "./slot.js";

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
  /** Guardrail files (guard state, Claude Code settings, git hooks), when the worktree is set up. */
  files?: AgentFiles;
  guard?: GuardState;
  /** When it last finished (so only work after that wakes it). */
  finishedAt?: number;
  /** Times it was woken for new work, for a limit. */
  wakes?: number[];
}

/** A PR waiting for a human's approval in the TUI. */
/** A human action waiting for the person to confirm it (passkey page or 1Claw). */
export interface PendingConfirm {
  id: string;
  title: string;
  via: "passkey" | "1claw";
  /** The passkey page. */
  url?: string;
  /** The 1Claw approval, once created. */
  approvalId?: string;
  at: number;
  /** Who asked: the TUI, or a client of the operator's MCP endpoint (an assistant, a script, whisp decide). */
  from: "tui" | "remote";
}

/** Environment variables coding agents and service commands never get. */
const SECRET_ENV = [...ONECLAW_ENV];
const withoutSecrets = (env: Record<string, string | undefined>) => Object.fromEntries(Object.entries(env).filter(([k]) => !SECRET_ENV.includes(k as never)));

export interface PendingApproval {
  number: number;
  title?: string;
  url?: string;
  author: string;
  /** What else it waits for (besides the human). */
  also: string[];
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
  /** The GitHub repo, "owner/name". */
  slug: string;
  /** Lead's machine: open a new board (the next generation) instead of resuming the current one. */
  fresh?: boolean;
  /** Start even if another computer seems to be running this machine's agents on the board. */
  force?: boolean;
  /** How long to listen for another computer in this slot before pairing. Default 5 s on Logos, 300 ms otherwise. */
  slotCheckMs?: number;
  team: TeamSpec;
  machine: string;
  env?: Record<string, string | undefined>;
  /** The shared network transport. Default: Logos from the environment. */
  transport?: () => Transport;
  /** Pair with the lead's machine using its invite code. */
  joinCode?: string;
  /** The coding agent command. Default: claude (Claude Code, headless). */
  agentCommand?: { bin: string; args: (o: { brief: string; mcpConfig: string; settings?: string }) => string[] };
  /** Register per-agent signing keys on GitHub (gh). Default true; tests turn it off. */
  registerKeys?: boolean;
  /** Start agents automatically once their project is ready. Default true. */
  autoStart?: boolean;
  /** Per-agent working trees (git worktrees under .whisper/work/). Default true. */
  worktrees?: boolean;
  /** Opens a confirmation page for the person. Default: the system browser (WHISPER_NO_BROWSER=1 turns it off). */
  openBrowser?: false | ((url: string) => void);
  /** 1Claw approvals client. Default: from ONECLAW_AGENT_API_KEY or ~/.whisper/1claw.json. */
  oneClaw?: OneClaw;
}

type HostEvents = {
  log: [string, "info" | "good" | "warn" | "bad"];
  change: [];
  /** An invite code for another machine to pair with. */
  invite: [{ machine: string; code: string; command: string }];
};

/** An A2A agent this machine serves to the team (a2a: in team.yml), under its own Whisper identity. */
export interface HostedService {
  name: string;
  spec: TeamA2ASpec;
  agent: WhisperAgent;
  bridge: A2ABridge;
  calls: number;
  last?: A2ACall & { at: number; by: string };
  /** The process running it (a2a.<name>.command), when whisp up starts it. */
  proc?: ChildProcess;
  /** Why its command isn't running, e.g. waiting for the person here to allow it. */
  why?: string;
}

/** A DM with the cards of a machine's A2A services, so machines paired before a service was added learn it. */
export const TEAM_CARDS = "team.cards";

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
  private slotGuard?: SlotGuard;
  private operatorProfile?: string;
  /** This computer's operator from a machine it used to run as (see start). */
  private staleOperator?: { id: string; name: string };
  /** Remote contacts this run has sent our operator's and services' cards to. */
  private readonly announced = new Set<string>();
  private slotView?: Transport;
  private stopping = false;
  private ensuring?: Promise<void>;
  readonly invites = new Map<string, string>();
  /** The person at this machine's TUI: approves human stages. Agents never get its key. */
  operator?: WhisperAgent;
  /** MCP for the person's own session, as the operator: whisper_decide, whisp decide. Never given to agents. */
  operatorMcp?: StableEndpoint;
  /** Human actions waiting for the person's confirmation. */
  readonly confirmations = new Map<string, PendingConfirm & { cancel: () => void }>();
  private confirmServer = new ConfirmServer();
  private oneclaw?: OneClaw;
  /** This machine's operator passkeys (public keys; the private keys never leave the authenticator). */
  private localKeys: PasskeyKey[] = [];
  /** The A2A agents this machine serves. */
  readonly services = new Map<string, HostedService>();
  /** Recent A2A calls made or served by this machine's identities, newest last. */
  readonly a2aCalls: Array<A2ACall & { at: number; who: string; peerName: string }> = [];
  policyHash?: string;
  /** Problems setting up the guardrails, shown in the TUI. */
  readonly issues: string[] = [];

  constructor(readonly o: HostOptions) {
    super();
    this.local = agentsOn(o.team, o.machine);
    if (!this.local.length) throw new Error(`no agents in the team run on machine "${o.machine}" (machines: ${machinesOf(o.team).join(", ")})`);
    this.policyHash = o.team.policy ? policyHash(o.team.policy) : undefined;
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
    this.timeline({ kind: "log", level, text });
  }

  // ---------------------------------------------------------------- timeline (whisp watch)

  private timelineFile?: string;
  /** One line per event, for `whisp watch`: this machine's log, and board activity from every machine. */
  private timeline(e: Record<string, unknown>) {
    if (!this.timelineFile) return;
    void appendFile(this.timelineFile, `${JSON.stringify({ at: Date.now(), machine: this.o.machine, ...e })}\n`).catch(() => undefined);
  }
  private changed() {
    this.emit("change");
  }
  /** A local identity's profile directory. */
  profilePath(name: string) {
    return join(this.home, this.profileOf(name));
  }
  /** The operator's profile folder: <key>.operator, or <key>.op-<machine> on a computer that changed machines. */
  get operatorPath(): string {
    return join(this.home, this.operatorProfile ?? this.profileOf("operator"));
  }
  profileOf(name: string) {
    return `${this.key.replace(/[^A-Za-z0-9._-]/g, "_")}.${name}`;
  }
  /** The board's key: "owner/name", or "owner/name#board" when team.yml names a board. Identities, worktrees and logs are kept per key. */
  get key(): string {
    return boardKey(this.o.slug, this.o.team.board);
  }
  /** Where this board's logs go: .whisper/logs, or .whisper/logs/<board>. */
  get logDir(): string {
    return this.o.team.board ? join(this.o.repoDir, ".whisper", "logs", this.o.team.board) : join(this.o.repoDir, ".whisper", "logs");
  }
  /** Team member names and the operators of the team's machines. */
  private isTeamName(n: string) {
    return !!this.o.team.agents[n] || !!this.o.team.a2a?.[n] || machinesOf(this.o.team).some((m) => operatorName(m) === n);
  }
  private get operatorNames() {
    return machinesOf(this.o.team).map(operatorName);
  }
  /** Every Whisper identity this host runs: the agents, the operator and the A2A services. */
  private get identities(): WhisperAgent[] {
    return [...[...this.agents.values()].map((h) => h.agent), ...(this.operator ? [this.operator] : []), ...[...this.services.values()].map((s) => s.agent)];
  }

  /** Who may call a service: "team" means this team's agents and operators. */
  private allowFor(spec: TeamA2ASpec) {
    return spec.allow === "team" ? [...Object.keys(this.o.team.agents), ...this.operatorNames] : spec.allow;
  }

  private svcCtx?: { env: Record<string, string | undefined>; home: string; logger: (n: string) => { debug(): void; warn(m: string): void } };
  private async startServices(env: Record<string, string | undefined>, home: string, logger: (n: string) => { debug(): void; warn(m: string): void }) {
    this.svcCtx = { env, home, logger };
    for (const name of a2aOn(this.o.team, this.o.machine)) await this.startService(name);
  }

  private async startService(name: string) {
    const { env, home, logger } = this.svcCtx!;
    const spec = this.o.team.a2a![name]!;
    const existing = this.services.get(name);
    const agent =
      existing?.agent ??
      (await agentFromEnv({
        env: { ...env, WHISPER_HOME: home, WHISPER_PROFILE: this.profileOf(name), WHISPER_NAME: name, WHISPER_FRAMEWORK: "a2a", WHISPER_CAPABILITIES: "a2a", WHISPER_TRANSPORTS: "hub" },
        transports: { hub: () => this.hub!.view() },
        logger: logger(name),
      }));
    const headers: Record<string, string> = {};
    for (const line of (spec.headersEnv ? (env[spec.headersEnv] ?? "") : "").split("\n")) {
      const i = line.indexOf(":");
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    if (spec.headersEnv && !Object.keys(headers).length) this.log(`${name}: ${spec.headersEnv} is not set, so no credentials are sent to ${spec.url}`, "warn");
    const bridge = bridgeFor(agent);
    bridge.setExpose({ url: spec.url, allow: this.allowFor(spec), headers });
    const svc: HostedService = existing ?? { name, spec, agent, bridge, calls: 0 };
    svc.spec = spec;
    this.services.set(name, svc);
    this.log(`${name}: serving the A2A agent at ${spec.url} to ${spec.allow === "team" ? "the team" : Array.isArray(spec.allow) ? spec.allow.join(", ") : `${spec.allow} contacts`}`, "good");
    if (spec.command) {
      if (await this.commandAllowed(name, spec)) await this.runServiceCommand(svc);
      else {
        svc.why = `waiting for you to allow its command: /a2a allow ${name}`;
        this.log(`${name}: team.yml asks this machine to run \`${spec.command}\` in ${this.commandCwd(spec)}. Check it, then allow it with /a2a allow ${name} (asked again whenever it changes)`, "warn");
      }
      return;
    }
    // Check it's there now, rather than at the first call.
    void this.probeService(name, spec.url, 5000);
  }

  private async probeService(name: string, url: string, ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    let last = "";
    while (!this.stopping) {
      try {
        const r = await fetch(new URL("/.well-known/agent-card.json", url), { signal: AbortSignal.timeout(Math.min(5000, Math.max(500, end - Date.now()))) });
        if (r.ok) return true;
        last = `${url} has no agent card (HTTP ${r.status}): is the A2A agent running?`;
      } catch {
        last = `can't reach ${url}: start the A2A agent, or fix a2a.${name}.url in team.yml`;
      }
      if (Date.now() >= end) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!this.stopping) this.log(`${name}: ${last}`, "warn");
    return false;
  }

  private async stopService(name: string, forget = true) {
    const svc = this.services.get(name);
    if (!svc) return;
    this.killServiceCommand(svc);
    if (forget) {
      svc.bridge.setExpose(undefined);
      svc.bridge.stop();
      await svc.agent.stop().catch(() => {});
      this.services.delete(name);
    }
  }

  // ---------------------------------------------------------------- a2a.<name>.command

  private commandCwd(spec: TeamA2ASpec) {
    const c = spec.cwd ?? ".";
    return c === "~" || c.startsWith("~/") ? join(homedir(), c.slice(1)) : isAbsolute(c) ? c : join(this.o.repoDir, c);
  }
  private commandHash(name: string, spec: TeamA2ASpec) {
    return createHash("sha256").update(JSON.stringify([this.key, name, spec.command, this.commandCwd(spec)])).digest("hex");
  }
  private get approvalsFile() {
    return join(this.home, "a2a-commands.json");
  }
  private async commandAllowed(name: string, spec: TeamA2ASpec) {
    const ok = JSON.parse(await readFile(this.approvalsFile, "utf8").catch(() => "{}")) as Record<string, string>;
    return ok[`${this.key}/${name}`] === this.commandHash(name, spec);
  }

  /** The person here allows a service's command (exactly this command, in this folder) and starts it. */
  async allowServiceCommand(name: string) {
    const svc = this.services.get(name);
    if (!svc?.spec.command) throw new Error(`no A2A service "${name}" with a command on this machine${this.services.size ? ` (here: ${[...this.services.keys()].join(", ")})` : ""}`);
    const ok = JSON.parse(await readFile(this.approvalsFile, "utf8").catch(() => "{}")) as Record<string, string>;
    ok[`${this.key}/${name}`] = this.commandHash(name, svc.spec);
    await writeFile(this.approvalsFile, JSON.stringify(ok, null, 2), { mode: 0o600 });
    svc.why = undefined;
    await this.runServiceCommand(svc);
  }

  private async runServiceCommand(svc: HostedService, attempt = 0) {
    if (this.stopping || svc.proc) return;
    const spec = svc.spec;
    const cwd = this.commandCwd(spec);
    if (!existsSync(cwd)) {
      svc.why = `its folder ${cwd} doesn't exist (a2a.${svc.name}.cwd)`;
      return this.log(`${svc.name}: not started: ${svc.why}`, "bad");
    }
    const logDir = this.logDir;
    await mkdir(logDir, { recursive: true });
    const out = createWriteStream(join(logDir, `a2a-${svc.name}.log`), { flags: "a" });
    const proc = spawn("sh", ["-c", spec.command!], { cwd, env: withoutSecrets({ ...process.env, ...this.o.env }), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    proc.stdout!.pipe(out, { end: false });
    proc.stderr!.pipe(out, { end: false });
    svc.proc = proc;
    const started = Date.now();
    this.log(`${svc.name}: started \`${spec.command}\` (log: .whisper/logs/a2a-${svc.name}.log)`);
    proc.on("error", (e) => this.log(`${svc.name}: could not start its command: ${e.message}`, "bad"));
    proc.on("close", (code, sig) => {
      out.end();
      if (svc.proc === proc) svc.proc = undefined;
      if (this.stopping || svc.why === "stopped") return;
      // Ran a while: start counting again. Crashing at once: back off, up to a minute.
      const n = Date.now() - started > 60_000 ? 0 : attempt + 1;
      const wait = Math.min(60, 2 ** n);
      svc.why = `exited (${sig ?? code}); restarting in ${wait} s`;
      this.log(`${svc.name}: its command ${svc.why}`, "warn");
      setTimeout(() => void this.runServiceCommand(svc, n), wait * 1000).unref?.();
      this.changed();
    });
    this.changed();
    if (await this.probeService(svc.name, spec.url, 30_000)) {
      svc.why = undefined;
      this.log(`${svc.name}: up at ${spec.url}`, "good");
    }
    this.changed();
  }

  private killServiceCommand(svc: HostedService) {
    const p = svc.proc;
    if (!p?.pid) return;
    svc.why = "stopped";
    svc.proc = undefined;
    try {
      process.kill(-p.pid, "SIGTERM"); // the whole process group: sh and what it started
    } catch {
      p.kill("SIGTERM");
    }
  }

  /** Every identity answers A2A calls (an agent that exposes nothing says so at once) and reports its calls. */
  private watchA2A(a: WhisperAgent) {
    const b = bridgeFor(a);
    b.onCall((c) => void this.recordCall(a, c));
  }
  private lastLogged = new Map<string, number>();
  private async recordCall(a: WhisperAgent, c: A2ACall) {
    const peerName = (await a.getContact(c.peer).catch(() => undefined))?.alias ?? c.peer.slice(0, 12);
    const who = a.identity.name;
    this.a2aCalls.push({ ...c, at: Date.now(), who, peerName });
    if (this.a2aCalls.length > 50) this.a2aCalls.shift();
    const svc = this.services.get(who);
    if (svc && c.direction === "in") {
      svc.calls++;
      svc.last = { ...c, at: Date.now(), by: peerName };
    }
    // One line per caller and service every 30 s: an A2A task is several calls (card, send, polls).
    const key = `${c.direction}|${who}|${c.peer}`;
    // Asking a contact that exposes nothing is how agents look for A2A agents: not a problem.
    if (c.status === 404 && c.path.startsWith("/.well-known/")) return;
    const failed = c.status === 0 || c.status >= 400;
    if (!failed && Date.now() - (this.lastLogged.get(key) ?? 0) < 30_000) return this.changed();
    this.lastLogged.set(key, Date.now());
    const what = c.direction === "in" ? `${peerName} → ${who}` : `${who} → ${peerName}`;
    this.log(`A2A ${what}: ${c.method} ${c.path} ${c.status || "no answer"}${c.error ? ` (${c.error.slice(0, 120)})` : ` in ${(c.ms / 1000).toFixed(1)} s`}`, failed ? "warn" : "info");
    this.changed();
  }

  /** Tell the other machines' identities about this machine's services. */
  /**
   * Hands this machine's operator and A2A services' cards to the remote teammates: on start, after
   * pairing, and when services change (again). A computer that paired before its operator existed
   * (or under another name) gets the person here onto the board this way, without pairing again.
   * `to`: just that contact, once per run (answering cards it sent).
   */
  private async announceCards(o: { to?: string; again?: boolean } = {}) {
    const cards = [...(this.operator ? [encodeCard(this.operator.card)] : []), ...[...this.services.values()].map((s) => encodeCard(s.agent.card))];
    if (!cards.length) return;
    for (const c of await this.primary.agent.contacts()) {
      const n = c.alias ?? "";
      if (c.trust !== "verified" || this.local.includes(n) || !this.isTeamName(n) || this.services.has(n)) continue;
      if (this.o.team.a2a?.[n] || n === operatorName(this.o.machine)) continue;
      if (o.to ? c.card.id !== o.to || this.announced.has(c.card.id) : !o.again && this.announced.has(c.card.id)) continue;
      this.announced.add(c.card.id);
      await this.primary.agent.send(c.card.id, TEAM_CARDS, { cards }).catch(() => undefined);
    }
  }
  /** Cards from a verified teammate's machine: its A2A services, and the person at it (op-<machine>). */
  private async onTeamCards(a: WhisperAgent, s: StoredMessage) {
    if (s.message.type !== TEAM_CARDS || s.direction !== "in") return;
    void a.markRead([s.message.id]).catch(() => undefined);
    const from = await a.getContact(s.message.from);
    const machine = from && from.trust === "verified" ? this.o.team.agents[from.alias ?? ""]?.machine : undefined;
    if (!machine || machine === this.o.machine) return;
    const cards = (s.message.body as { cards?: unknown })?.cards;
    let newOperator: string | undefined;
    for (const raw of Array.isArray(cards) ? cards.slice(0, 20) : []) {
      let card: ContactCard;
      try {
        card = decodeCard(String(raw));
      } catch {
        continue;
      }
      const service = this.o.team.a2a?.[card.name]?.machine === machine;
      const operator = card.name === operatorName(machine);
      if (!service && !operator) continue;
      // Also when it's already a contact but unverified (it wrote to us before these cards arrived).
      for (const id of this.identities) {
        if (card.id === id.id || (await id.getContact(card.id))?.trust === "verified") continue;
        await this.trust(id, card);
        if (operator && (await id.getContact(card.id))?.trust === "verified") newOperator = card.name;
      }
    }
    // Answer with ours (once), so a computer that restarted after us learns them too.
    await this.announceCards({ to: s.message.from });
    if (!newOperator) return;
    this.log(`${newOperator} (the person at ${machine}) is known now`, "good");
    await this.ensureProject();
    this.changed();
  }


  async start(): Promise<void> {
    const env = { ...process.env, ...this.o.env };
    const inner = this.o.transport?.() ?? logosFromEnv(env);
    this.hub = new TransportHub(inner);
    const home = env.WHISPER_HOME ?? join(homedir(), ".whisper");
    this.home = home;
    // One computer per machine slot: start asking who else runs it now, decide before pairing.
    const slotAsked = Date.now();
    const slotCheck = this.beginSlotCheck(home).catch((e: Error) => this.log(`couldn't check whether another computer runs ${this.o.machine}: ${e.message}`, "warn"));
    const slotWait = this.o.slotCheckMs ?? (inner.name === "logos" ? 5000 : 300);
    const logDir = this.logDir;
    await mkdir(logDir, { recursive: true }).catch(() => undefined);
    this.timelineFile = join(logDir, "timeline.jsonl");
    // Board activity already in the timeline (from before a restart) isn't written again.
    for (const l of (await readFile(this.timelineFile, "utf8").catch(() => "")).split("\n").slice(-2000)) {
      try {
        const e = JSON.parse(l) as { kind?: string; at?: number };
        if (e.kind === "board" && typeof e.at === "number") this.activitySeen = Math.max(this.activitySeen, e.at);
      } catch {
        // partial line
      }
    }
    this.timeline({ kind: "start", text: `whisp up on ${this.o.machine}: ${this.local.join(", ")}` });
    if (this.o.worktrees !== false) await this.prepareGit();
    const logger = (name: string) => ({ debug: () => {}, warn: (m: string) => (/^(logos|waku): (history|backfill)|WHISPER_PASSPHRASE/.test(m) ? undefined : this.log(`${name}: ${m}`, "warn")) });
    const opName = operatorName(this.o.machine);
    const loadOperator = (profile: string) =>
      agentFromEnv({
        env: { ...env, WHISPER_HOME: home, WHISPER_PROFILE: profile, WHISPER_NAME: opName, WHISPER_FRAMEWORK: "human", WHISPER_TRANSPORTS: "hub" },
        transports: { hub: () => this.hub!.view() },
        logger: logger(opName),
      });
    // The person at this computer is op-<machine>. An identity is named on its first run, so a computer
    // that first ran as another machine has an operator with that machine's name: leave it, use a new one.
    const own = this.profileOf(opName);
    this.operatorProfile = existsSync(join(home, own)) ? own : this.profileOf("operator");
    this.operator = await loadOperator(this.operatorProfile);
    if (this.operator.identity.name !== opName) {
      const old = this.operator;
      this.staleOperator = { id: old.id, name: old.identity.name };
      await old.stop();
      this.operatorProfile = own;
      this.operator = await loadOperator(own);
      this.log(`this computer's operator was ${old.identity.name} (from when it ran as that machine); the person here is ${opName} now`, "warn");
    }

    for (const name of this.local) {
      const profile = this.profileOf(name);
      const agent = await agentFromEnv({
        env: { ...env, WHISPER_HOME: home, WHISPER_PROFILE: profile, WHISPER_NAME: name, WHISPER_FRAMEWORK: "claude-code", WHISPER_TRANSPORTS: "hub" },
        transports: { hub: () => this.hub!.view() },
        // Store-history misses are routine on the public fleet; a fresh store key is expected on first run.
        logger: logger(name),
      });
      await resumeInvites(agent);
      const mcp = await serveStableMcp(agent, join(home, profile));
      const worktree = this.o.worktrees === false ? this.o.repoDir : (this.o.team.board ? join(this.o.repoDir, ".whisper", "work", this.o.team.board, name) : join(this.o.repoDir, ".whisper", "work", name));
      const h: HostedAgent = { name, agent, mcp, worktree, state: "waiting", lines: [], restarts: 0, why: "waiting for the project" };
      this.agents.set(name, h);
      agent.on("group", (g) => void this.onGroup(h, g));
      agent.on("presence", () => this.changed());
      agent.on("invite", (e) => void this.onPaired(e.cards, `${e.peer.card.name} joined with an invite code`));
      agent.on("message", () => this.boardChanged());
      if (this.o.worktrees !== false) await this.ensureWorktree(h);
      if (this.policyHash) await agent.setPresence({ policy: this.policyHash });
    }
    this.localKeys = await readFile(join(this.operatorPath, "passkeys.json"), "utf8").then((t) => JSON.parse(t) as PasskeyKey[]).catch(() => []);
    const oc = this.o.oneClaw ?? (await oneClawConfig(env, home).then((c) => (c ? new OneClaw(c) : undefined)));
    this.oneclaw = oc;
    await this.confirmServer.start();
    this.operatorMcp = await serveStableMcp(this.operator, this.operatorPath, undefined, {
      human: {
        decide: async (_project, ref, answer) => (await this.humanDecide(ref, answer, "remote")).text,
        approve: async (_project, n, ok, note) => (await this.humanApprove(n, ok, note, "remote")).text,
      },
    });
    this.operator.on("group", () => void this.changedSoon());
    this.operator.on("message", () => this.boardChanged());
    await this.startServices(env, home, logger);
    for (const a of this.identities) {
      this.watchA2A(a);
      a.on("message", (m) => void this.onTeamCards(a, m));
    }
    if (this.o.worktrees !== false) for (const h of this.agents.values()) await this.setupGuardrails(h);
    // Teammates on this machine (and its operator) know each other.
    for (const a of this.identities) for (const b of this.identities) if (a !== b) await this.trust(a, b.card);
    // And every identity, including one added since the last start (an A2A service), knows the remote teammates.
    for (const c of await this.primary.agent.contacts()) {
      if (c.trust !== "verified" || !this.isTeamName(c.alias ?? "") || this.local.includes(c.alias ?? "")) continue;
      for (const a of this.identities) if (a !== this.primary.agent && !(await a.getContact(c.card.id))?.alias) await this.trust(a, c.card);
    }
    await this.forgetStaleOperator();
    await this.warnLeftovers();
    this.log(`${this.local.join(", ")} ready on ${this.o.machine} (one shared ${inner.name} connection)`, "good");

    await slotCheck;
    await new Promise((r) => setTimeout(r, Math.max(0, slotAsked + slotWait - Date.now())));
    this.decideSlot();
    await this.slotGuard?.run(Object.fromEntries([...this.agents.values()].map((h) => [h.name, h.agent.id])));
    await this.pair();
    await this.ensureProject();
    await this.afterBoard().catch(() => undefined); // see the board as it stands once its tasks are there
    await this.announceCards();
    for (const h of this.agents.values()) await this.maybeStart(h);
    this.watchUpstream();
    this.changed();
  }

  // ---------------------------------------------------------------- reloading team.yml

  private upstreamTimer?: NodeJS.Timeout;
  private upstreamSeen = "";
  /** Tells the person when team.yml (or the spec) changed on GitHub, so they can /reload. */
  private watchUpstream() {
    if (this.o.worktrees === false || !existsSync(join(this.o.repoDir, ".git"))) return;
    const check = async () => {
      await this.git(["fetch", "-q", "origin"]);
      const files = [".whisper/team.yml", ...(this.o.team.spec ? [this.o.team.spec] : [])];
      const changed = (await this.git(["diff", "--name-only", "HEAD", "@{u}", "--", ...files])).split("\n").filter(Boolean);
      const key = changed.length ? await this.git(["rev-parse", "@{u}"]) : "";
      if (!changed.length || key === this.upstreamSeen) return;
      this.upstreamSeen = key;
      this.log(`${changed.join(" and ")} changed on GitHub: /reload to pull and apply it (new tasks, guardrails, A2A services)`, "warn");
    };
    this.upstreamTimer = setInterval(() => void check().catch(() => undefined), 120_000);
    this.upstreamTimer.unref?.();
  }

  /** Pulls the repo, reads team.yml again and applies it (see reload). */
  async reloadFromDisk(): Promise<string[]> {
    if (existsSync(join(this.o.repoDir, ".git"))) {
      await this.git(["pull", "-q", "--ff-only"]).catch((e) => {
        throw new Error(`git pull failed in ${this.o.repoDir}: ${(e as Error).message.split("\n")[0]}`);
      });
    }
    const file = join(this.o.repoDir, ".whisper", "team.yml");
    return this.reload(parseTeam(await readFile(file, "utf8"), file));
  }

  /**
   * Applies a changed team.yml while running: new tasks, guardrails, A2A services, briefs for agents
   * started from now on. Changing who is on the team (agents, lead, machines) needs a restart: refused.
   */
  async reload(next: TeamSpec): Promise<string[]> {
    const prev = this.o.team;
    const who = (t: TeamSpec) => JSON.stringify([t.lead, Object.entries(t.agents).map(([n, a]) => [n, a.machine]).sort()]);
    if (who(prev) !== who(next)) throw new Error("team.yml changes who is on the team (agents, machines or the lead): /restart to apply that");
    if (next.project && next.project.toLowerCase() !== this.o.slug.toLowerCase()) throw new Error(`team.yml is for ${next.project}, not ${this.o.slug}`);
    if ((next.board ?? "") !== (prev.board ?? "")) throw new Error(`team.yml now names board ${next.board ?? "(none)"}, not ${prev.board ?? "(none)"} (another branch checked out?): restart whisp up for that board`);
    const out: string[] = [];
    this.o.team = next;
    const newTasks = next.tasks.filter((t) => !prev.tasks.some((p) => p.id === t.id));
    if (newTasks.length) out.push(`${newTasks.length} new task${newTasks.length > 1 ? "s" : ""}: ${newTasks.map((t) => t.id).join(", ")}${this.hasLead ? "" : " (the lead's machine adds them to the board)"}`);
    const hash = next.policy ? policyHash(next.policy) : undefined;
    if (hash !== this.policyHash) {
      this.policyHash = hash;
      for (const h of this.agents.values()) {
        await h.agent.setPresence({ policy: hash ?? "" });
        if (this.o.worktrees !== false) await this.setupGuardrails(h);
      }
      await this.refreshGuards().catch(() => {});
      out.push(`guardrails updated${hash ? ` (policy ${hash})` : " (none)"}`);
    } else if (JSON.stringify(prev.agents) !== JSON.stringify(next.agents) && this.o.worktrees !== false) {
      // Ownership and permissions live in the guard state too.
      for (const h of this.agents.values()) await this.setupGuardrails(h);
      out.push("roles and ownership updated");
    }
    const mine = (t: TeamSpec) => Object.fromEntries(a2aOn(t, this.o.machine).map((n) => [n, JSON.stringify(t.a2a![n])]));
    const [was, now] = [mine(prev), mine(next)];
    for (const n of Object.keys(was)) {
      if (now[n] === was[n]) continue;
      await this.stopService(n, !now[n]);
      if (!now[n]) out.push(`A2A service ${n} stopped`);
    }
    for (const n of Object.keys(now)) {
      if (now[n] === was[n]) continue;
      if (!this.svcCtx) continue;
      const fresh = !this.services.has(n);
      await this.startService(n);
      if (fresh) {
        const a = this.services.get(n)!.agent;
        this.watchA2A(a);
        a.on("message", (m) => void this.onTeamCards(a, m));
        for (const b of this.identities) if (b !== a) {
          await this.trust(a, b.card);
          await this.trust(b, a.card);
        }
        for (const c of await this.primary.agent.contacts()) if (c.trust === "verified" && this.isTeamName(c.alias ?? "") && !this.local.includes(c.alias ?? "")) await this.trust(a, c.card);
      }
      out.push(`A2A service ${n} ${fresh ? "started" : "updated"}`);
    }
    if (Object.keys(now).some((n) => now[n] !== was[n])) await this.announceCards({ again: true });
    for (const k of ["spec", "conventions", "finish"] as const) if (prev[k] !== next[k]) out.push(`${k} changed: agents started from now on get it`);
    if (JSON.stringify(prev.a2a ?? {}) !== JSON.stringify(next.a2a ?? {}) && !out.some((l) => l.startsWith("A2A"))) out.push("A2A services on other machines changed");
    await this.ensureProject();
    this.boardChanged();
    if (!out.length) out.push("nothing changed");
    this.log(`team.yml reloaded: ${out.join("; ")}`, "good");
    return out;
  }

  // ---------------------------------------------------------------- git

  private async git(args: string[], cwd = this.o.repoDir) {
    return (await run("git", args, { cwd })).stdout.trim();
  }

  private baseRef?: string;
  private async prepareGit() {
    await this.git(["fetch", "-q", "origin"]).catch((e) => this.log(`git fetch failed: ${(e as Error).message.split("\n")[0]}`, "warn"));
    const base = this.o.team.policy?.branches.base;
    this.baseRef = base ? `origin/${base}` : await this.git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => "origin/main");
    // Keep the agents' worktrees and logs out of the humans' git status.
    const common = await this.git(["rev-parse", "--git-common-dir"]);
    const exclude = join(this.o.repoDir, common, "info", "exclude");
    const cur = await readFile(exclude, "utf8").catch(() => "");
    const add = [".whisper/work/", ".whisper/logs/"].filter((l) => !cur.split("\n").includes(l));
    if (add.length) {
      await mkdir(join(this.o.repoDir, common, "info"), { recursive: true });
      await appendFile(exclude, `${cur && !cur.endsWith("\n") ? "\n" : ""}# whisp up\n${add.join("\n")}\n`);
    }
  }

  private async ensureWorktree(h: HostedAgent) {
    if (existsSync(join(h.worktree, ".git"))) return;
    await mkdir(join(this.o.repoDir, ".whisper", "work"), { recursive: true });
    await this.git(["worktree", "prune"]).catch(() => {});
    await this.git(["worktree", "add", "-q", "--detach", h.worktree, this.baseRef ?? "origin/main"]);
    this.log(`${h.name}: own worktree at ${relative(this.o.repoDir, h.worktree)}`);
  }

  private home = "";

  /** Guard state, Claude Code settings, git hooks and signing for one agent's worktree. */
  private async setupGuardrails(h: HostedAgent) {
    const files = agentFiles(join(this.home, this.profileOf(h.name)));
    const p = this.o.team.policy;
    let signing;
    if (p && p.commits.sign === "ssh" && p.commits.signingKey === "per-agent") {
      signing = await ensureSigningKey(files.dir, `whisper ${this.o.slug} ${h.name}`);
      if (this.o.registerKeys !== false) {
        const r = await registerSigningKey(signing, `whisper ${this.o.slug} ${h.name}`);
        if (r.ok && r.added) this.log(`${h.name}: signing key added to your GitHub account`, "good");
        if (!r.ok) this.issue(`${h.name}: couldn't add its signing key to GitHub, so its commits won't show as Verified${r.hint ? `. Fix: ${r.hint}, then restart` : ""}`);
      }
    }
    const git = await setupWorktreeGit({ repoDir: this.o.repoDir, worktree: h.worktree, policy: p, files, agent: h.name, slug: this.o.slug, signing });
    for (const n of git.notes) this.issue(`${h.name}: ${n}`);
    if (p && p.commits.sign !== "off") {
      const s = await signingWorks(h.worktree);
      if (!s.ok) this.issue(`${h.name}: commit signing doesn't work (${s.error}); its commits will be refused`);
    }
    h.files = files;
    h.guard = guardStateFor({
      team: this.o.team, agent: h.name, worktree: h.worktree, repoDir: this.o.repoDir, whisperHome: this.home,
      otherWorktrees: this.local.filter((n) => n !== h.name).map((n) => join(this.o.repoDir, ".whisper", "work", n)),
      chainHooks: git.chainHooks,
    });
    await writeJsonAtomic(files.state, h.guard);
    await writeJsonAtomic(files.settings, claudeSettings({ files, whisperHome: this.home }));
  }

  private issue(text: string) {
    if (!this.issues.includes(text)) this.issues.push(text);
    this.log(text, "warn");
  }

  private boardTimer?: NodeJS.Timeout;
  /** Project messages change what may merge: refresh the mergers' guard state (debounced). */
  private boardChanged() {
    if (this.boardTimer) return;
    this.boardTimer = setTimeout(() => {
      this.boardTimer = undefined;
      void this.refreshGuards().catch((e) => this.log(`guard refresh failed: ${(e as Error).message}`, "warn"));
      void this.afterBoard().catch(() => undefined);
      this.changed();
    }, 150);
    this.boardTimer.unref?.();
  }
  private changedSoon() {
    this.boardChanged();
  }

  private decisionsSeen?: Set<string>;
  private activitySeen = 0;
  private lastSummary?: string;
  /** Whether this host has seen the board with work left: a summary is written only when a run ends while it watches. */
  private sawUnfinished = false;
  /** Writes the current run's summary from the board; returns the file. */
  async writeSummary(board?: Board): Promise<string | undefined> {
    const b = board ?? (await this.board());
    if (!b?.tasks.length) return undefined;
    const file = join(this.logDir, `summary-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
    await writeFile(file, runSummary(b, { a2a: this.a2aCalls, machine: this.o.machine }));
    return file;
  }

  /** After board changes: tell the person about questions, log activity, wake agents with new work, sum up a finished run. */
  private async afterBoard() {
    if (this.stopping) return;
    const board = await this.board();
    if (!board) return;
    const name = (id?: string) => (id ? (board.project?.team?.[id]?.name ?? id.slice(0, 10)) : "?");
    // Board activity, from every machine, into the timeline.
    for (const a of [...board.activity].sort((x, y) => x.at - y.at)) {
      if (a.at <= this.activitySeen) continue;
      this.timeline({ kind: "board", at: a.at, by: name(a.by), text: a.summary });
    }
    this.activitySeen = Math.max(this.activitySeen, ...board.activity.map((a) => a.at));
    // Questions for a person.
    const first = !this.decisionsSeen;
    this.decisionsSeen ??= new Set();
    board.decisions.forEach((d, i) => {
      const key = `${d.decisionId}:${d.answer ? "a" : "q"}`;
      if (this.decisionsSeen!.has(key)) return;
      this.decisionsSeen!.add(key);
      if (d.answer) {
        if (!first) this.log(`decided ${d.decisionId}: ${d.answer} (${name(d.answeredBy)})`, "good");
      } else {
        this.log(`question for you (${i + 1}) from ${name(d.askedBy)}: ${d.question}${d.options?.length ? `  ${d.options.map((o, j) => `${String.fromCharCode(97 + j)}) ${o}`).join("  ")}` : ""}  → /decide ${i + 1} ${d.options?.length ? "a|b|…|your words" : "<your answer>"} (or whisp decide in another terminal)`, "warn");
      }
    });
    await this.wakeAgents(board);
    await this.publishPasskey(board);
    // The run is over: every task finished, nothing open. Once per state of the board, and only for a run
    // that ended while this host watched (at start the board may be finished only because team.yml's new
    // tasks aren't on it yet).
    const finished = board.tasks.length > 0 && board.tasks.every((t) => ["done", "rejected", "failed"].includes(t.status)) && !board.prs.some((p) => p.state !== "merged");
    if (!finished) this.sawUnfinished = true;
    if (finished && this.sawUnfinished) {
      const key = summaryKey(board);
      const keyFile = join(this.logDir, ".summary-key");
      this.lastSummary ??= await readFile(keyFile, "utf8").catch(() => "");
      if (key !== this.lastSummary) {
        this.lastSummary = key;
        const file = (await this.writeSummary(board))!; // finished means there are tasks
        await writeFile(keyFile, key);
        this.log(`run finished: every task is done. Summary: ${relative(this.o.repoDir, file)} (whisp watch --summary)`, "good");
        this.timeline({ kind: "summary", file });
      }
    }
  }

  /**
   * A finished agent starts again when there is new work for it: a task given to it or reopened, a review
   * asked of it, a person's answer, its PR reviewed, a mention, or (the lead) a PR ready to merge.
   */
  private async wakeAgents(board: Board) {
    if (this.o.autoStart === false) return;
    const queue = mergeQueue(board);
    for (const h of this.agents.values()) {
      if (h.state !== "done" || h.proc) continue;
      const since = h.finishedAt ?? 0;
      const me = h.agent.id;
      const why: string[] = [];
      for (const t of board.tasks) if (t.assignee === me && t.status === "open" && !t.blockedBy?.length && t.updatedAt > since) why.push(`task ${t.key ?? t.taskId} (${t.title})`);
      if (board.lead === me) for (const q of queue) if (q.ready && q.pr.updatedAt > since) why.push(`#${q.pr.number} is ready to merge`);
      const evs = await new Coordinator(h.agent)
        .events(since, { project: board.groupId, kinds: ["task_assigned", "task_unblocked", "review_requested", "review_result", "stage_needed", "decision_answered", "mention"] })
        .catch(() => []);
      why.push(...evs.map((e) => e.summary));
      if (!why.length) continue;
      // At most 3 wakes an hour, so an agent that can't make progress doesn't loop.
      h.wakes = (h.wakes ?? []).filter((t) => Date.now() - t < 3600_000);
      if (h.wakes.length >= 3) continue;
      h.wakes.push(Date.now());
      this.log(`${h.name}: starting again for new work: ${[...new Set(why)].slice(0, 3).join("; ")}`, "good");
      h.state = "waiting";
      h.restarts = 0;
      await this.startAgent(h.name, true).catch((e) => this.line(h, `couldn't start: ${(e as Error).message}`));
    }
  }

  /** Questions on the board, oldest first (numbered from 1 for /decide). */
  async decisions(): Promise<BoardDecision[]> {
    return (await this.board())?.decisions ?? [];
  }

  /** The person here decides an open question (typed in the TUI). Waits until it is sent, confirmation included. */
  async decide(ref: string, answer: string): Promise<BoardDecision> {
    return (await this.humanDecide(ref, answer, "tui")).done;
  }

  /**
   * Answers a question as this machine's person. From the TUI it is sent at once when the policy accepts the
   * TUI; otherwise (and always for a remote client: an assistant on the operator's MCP endpoint, whisp decide)
   * the person confirms first, with a passkey here or in 1Claw. Returns at once with where to confirm.
   */
  async humanDecide(ref: string, answer: string, from: "tui" | "remote"): Promise<{ text: string; pending?: PendingConfirm; done: Promise<BoardDecision> }> {
    const op = this.operator;
    if (!op) throw new Error("not started");
    const g = await this.projectGroup(op);
    if (!g) throw new Error("this machine's operator isn't in the project yet");
    const r = await this.withConfirmation(from, (proof) => new Coordinator(op).decide(g.id, ref, answer, { proof }));
    const done = r.done.then((d) => {
      this.boardChanged();
      if (r.pending) this.log(`you confirmed: ${d.decisionId} decided "${d.answer}" (${r.pending.via})`, "good");
      return d;
    });
    done.catch((e) => r.pending && this.log(`not sent: ${r.pending.title}: ${(e as Error).message}`, "warn"));
    const text = r.pending ? this.pendingText(r.pending) : `Decided: ${(await done).answer}. The agent that asked is told, and the answer binds the whole team.`;
    return { text, pending: r.pending, done };
  }

  /** The human at this TUI approves (or rejects) a PR's human stage. Waits until it is sent. */
  async approve(number: number, ok: boolean, note?: string) {
    return (await this.humanApprove(number, ok, note, "tui")).done;
  }

  /** Passes (or sends back) a PR's human stage as this machine's person; see humanDecide for how it's confirmed. */
  async humanApprove(number: number, ok: boolean, note: string | undefined, from: "tui" | "remote") {
    if (!this.operator) throw new Error("not started");
    const op = this.operator;
    const g = await this.projectGroup(op);
    if (!g) throw new Error("this machine's operator isn't in the project yet (the lead adds it once paired)");
    const head = await this.prHead(number);
    const r = await this.withConfirmation(from, (proof) => new Coordinator(op).stageResult(g.id, number, "human", ok, note, { head, proof }), { note });
    const done = r.done.then((gates) => {
      this.boardChanged();
      if (r.pending) this.log(`you confirmed: #${number} ${ok ? "approved" : "sent back"} (${r.pending.via})`, "good");
      return gates;
    });
    done.catch((e) => r.pending && this.log(`not sent: ${r.pending.title}: ${(e as Error).message}`, "warn"));
    let text: string;
    if (r.pending) text = this.pendingText(r.pending);
    else {
      const open = (await done).filter((x) => !x.ok);
      text = `#${number} ${ok ? "approved" : "sent back"}. ${open.length ? `Still waiting for: ${open.map((x) => x.detail).join("; ")}` : "All gates passed: ready to merge."}`;
    }
    return { text, pending: r.pending, done };
  }

  private pendingText(p: PendingConfirm) {
    return p.via === "passkey"
      ? `Not sent yet. The person confirms it on this machine with their passkey: ${p.url} (opened in their browser). It is sent the moment they do; the TUI and whisp watch show it. Don't ask again.`
      : `Not sent yet. The person approves it in 1Claw (dashboard or mobile app${p.approvalId ? `, approval ${p.approvalId}` : ""}). It is sent the moment they do. Don't ask again.`;
  }

  /** The PR's head commit, so the person approves exactly what they saw (gh; undefined if it can't tell). */
  private async prHead(number: number): Promise<string | undefined> {
    return promisify(execFile)("gh", ["pr", "view", String(number), "--repo", this.o.slug, "--json", "headRefOid", "-q", ".headRefOid"], { cwd: this.o.repoDir, timeout: 15_000 })
      .then((r) => r.stdout.trim() || undefined)
      .catch(() => undefined);
  }

  /**
   * Runs `send` with a proof provider. Resolves as soon as it is clear whether the person must confirm
   * (`pending`) or the action went straight through; `done` settles when it has been sent.
   */
  private async withConfirmation<T>(from: "tui" | "remote", send: (proof: (a: HumanAction, ctx: { board: Board; decision?: BoardDecision; pr?: BoardPr }) => Promise<HumanProof | undefined>) => Promise<T>, extra: { note?: string } = {}) {
    let started!: (p: PendingConfirm | undefined) => void;
    const startedP = new Promise<PendingConfirm | undefined>((r) => (started = r));
    const done = send(async (action, ctx) => {
      const c = this.confirm(action, ctx, from, extra);
      started(c.pending);
      return c.proof;
    });
    const pending = await Promise.race([startedP, done.then(() => undefined)]);
    return { pending, done };
  }

  /** Starts the person's confirmation of `action`, or says none is needed (the TUI, when the policy accepts it). */
  private confirm(action: HumanAction, ctx: { board: Board; decision?: BoardDecision; pr?: BoardPr }, from: "tui" | "remote", extra: { note?: string; only?: "passkey" } = {}): { pending?: PendingConfirm; proof: Promise<HumanProof | undefined> } {
    const methods = extra.only ? [extra.only] : confirmMethods(this.o.team.policy);
    if (from === "tui" && methods.includes("tui") && !extra.only) return { proof: Promise.resolve(undefined) };
    const keys = ctx.board.operatorKeys[this.operator!.id] ?? [];
    const usePasskey = methods.includes("passkey") && keys.length > 0;
    const use1claw = !usePasskey && methods.includes("1claw") && !!this.oneclaw;
    if (!usePasskey && !use1claw) {
      const ways = [methods.includes("passkey") && "a passkey (/passkey add in the TUI)", methods.includes("1claw") && "1Claw (set ONECLAW_AGENT_API_KEY for whisp up)"].filter(Boolean).join(" or ");
      throw new Error(
        from === "remote"
          ? `this needs the person's confirmation, and none is set up on ${this.o.machine}: ${ways ? `set up ${ways}, or ` : ""}${methods.includes("tui") ? "do it in the whisp up TUI" : "change policy.confirm"}`
          : `the team's policy (confirm: ${methods.join(", ")}) needs ${ways || "a confirmation this machine can't give"}`,
      );
    }
    const view = this.viewFor(action, ctx, extra.note);
    let pending: PendingConfirm;
    let proof: Promise<HumanProof>;
    let cancel: () => void;
    if (usePasskey) {
      const r = this.confirmServer.assert(action, keys, view);
      pending = { id: r.token, title: view.title, via: "passkey", url: r.url, at: Date.now(), from };
      proof = r.done;
      cancel = () => this.confirmServer.cancel(r.token);
      this.openBrowser(r.url);
      this.log(`confirm with your passkey: ${view.title} → ${r.url}`, "warn");
    } else {
      const r = this.oneclaw!.request({ action, view, repo: this.o.slug, trust: this.o.team.policy?.oneclaw, strict: !methods.includes("tui"), onWarn: (m) => this.log(`1Claw: ${m}`, "warn") });
      pending = { id: `1claw-${Date.now().toString(36)}`, title: view.title, via: "1claw", at: Date.now(), from };
      void r.id.then((id) => {
        pending.approvalId = id;
        this.log(`approve it in 1Claw: ${view.title} (approval ${id})`, "warn");
        this.changed();
      }, (e) => this.log(`1Claw: ${(e as Error).message}`, "bad"));
      proof = r.done;
      cancel = () => void r.cancel();
    }
    this.confirmations.set(pending.id, Object.assign(pending, { cancel })); // the same object: approvalId lands later
    const settle = () => {
      this.confirmations.delete(pending.id);
      this.changed();
    };
    proof.then(settle, settle);
    this.changed();
    return { pending, proof };
  }

  /** Cancels a pending confirmation (nothing is sent). */
  cancelConfirmation(id: string) {
    this.confirmations.get(id)?.cancel();
  }

  private openBrowser(url: string) {
    if (this.o.openBrowser === false || (this.o.env ?? process.env).WHISPER_NO_BROWSER === "1") return;
    if (typeof this.o.openBrowser === "function") return this.o.openBrowser(url);
    const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
    const p = spawn(cmd as string, args as string[], { stdio: "ignore", detached: true });
    p.on("error", () => undefined);
    p.unref();
  }

  /** What the person reads before confirming: from the board, never from the client that asked. */
  private viewFor(action: HumanAction, ctx: { board: Board; decision?: BoardDecision; pr?: BoardPr }, note?: string): ConfirmView {
    const name = (id?: string) => (id ? (ctx.board.project?.team?.[id]?.name ?? id.slice(0, 10)) : "?");
    if (action.kind === "decide") {
      const d = ctx.decision ?? ctx.board.decisions.find((x) => x.decisionId === action.decisionId);
      return {
        title: `Answer ${name(d?.askedBy)}'s question`,
        lines: [d?.question ?? action.decisionId, `Your answer: ${action.answer}`, "It binds the whole team."],
        fields: [["Project", this.o.slug], ["Asked by", name(d?.askedBy)], ["Question", action.decisionId], ...(d?.context ? [["Context", d.context.slice(0, 600)] as [string, string]] : [])],
      };
    }
    if (action.kind === "stage") {
      const pr = ctx.pr ?? ctx.board.prs.find((p) => p.number === action.number);
      const reviews = (pr?.reviews ?? []).map((r) => `${name(r.by)}: ${r.verdict}${r.evidence?.length ? ` (ran ${r.evidence.map((e) => `${e.command} ${e.ok ? "✓" : "✗"}`).join(", ")})` : ""}`);
      return {
        title: `${action.ok ? "Approve" : "Send back"} PR #${action.number}${pr?.title ? `: ${pr.title}` : ""}`,
        lines: [action.ok ? "This passes the PR's human stage. The lead merges it once every other gate passes." : `This sends it back to ${name(pr?.author)}${note ? `: ${note}` : ""}.`],
        fields: [
          ["Project", this.o.slug], ["Author", name(pr?.author)], ...(pr?.branch ? [["Branch", pr.branch] as [string, string]] : []),
          ["Head commit", action.head ?? "unknown (gh couldn't tell)"], ...(pr?.files?.length ? [["Files", pr.files.slice(0, 15).join(", ") + (pr.files.length > 15 ? ` and ${pr.files.length - 15} more` : "")] as [string, string]] : []),
          ...(reviews.length ? [["Reviews", reviews.join("; ")] as [string, string]] : []), ...(pr?.url ? [["Link", pr.url] as [string, string]] : []),
        ],
      };
    }
    return { title: `Add a passkey for ${operatorName(this.o.machine)}`, lines: ["Confirm with a passkey you already registered, so the new one is trusted too."], fields: [["Project", this.o.slug], ["New passkey", action.credentialId.slice(0, 16)]] };
  }

  private publishing = false;
  /** A passkey made for another project (or before this board existed) is published here as this operator's first. */
  private async publishPasskey(board: Board) {
    const op = this.operator;
    if (!op || this.publishing || !this.localKeys.length || !board.project?.team?.[op.id]?.operator || board.operatorKeys[op.id]?.length) return;
    this.publishing = true;
    try {
      await new Coordinator(op).addPasskey(board.groupId, this.localKeys[0]!);
      this.log(`your passkey ${this.localKeys[0]!.credentialId.slice(0, 12)} is on the board: every machine checks your confirmations against it`, "good");
    } catch (e) {
      this.log(`couldn't publish your passkey: ${(e as Error).message}`, "warn");
    } finally {
      this.publishing = false;
    }
  }

  /** This machine's passkeys: on this machine, and on the board (what every machine checks against). */
  async passkeys(): Promise<{ local: PasskeyKey[]; board: PasskeyKey[] }> {
    const board = await this.board();
    return { local: this.localKeys, board: (this.operator && board?.operatorKeys[this.operator.id]) || [] };
  }

  /**
   * The person creates a passkey for this machine's operator (only from the TUI: a remote client can't start it).
   * The first one is published as is; a later one is confirmed with one already on the board.
   */
  async addPasskey(): Promise<{ url: string; done: Promise<PasskeyKey> }> {
    const op = this.operator;
    if (!op) throw new Error("not started");
    const g = await this.projectGroup(op);
    if (!g) throw new Error("this machine's operator isn't in the project yet");
    const r = this.confirmServer.register({ id: op.id, name: `${operatorName(this.o.machine)} · ${this.o.slug}` }, {
      title: `Create a passkey for ${operatorName(this.o.machine)}`,
      lines: [`Whisper uses it to check that you, not an assistant or agent, confirmed answers and approvals in ${this.o.slug}.`],
      fields: [["Machine", this.o.machine], ["Identity", op.id.slice(0, 16)]],
    });
    this.openBrowser(r.url);
    const done = r.done.then(async (key) => {
      const coord = new Coordinator(op);
      await coord.addPasskey(g.id, key, {
        proof: async (action, ctx) => {
          const c = this.confirm(action, ctx, "tui", { only: "passkey" });
          return c.proof;
        },
      });
      this.localKeys = [...this.localKeys.filter((k) => k.credentialId !== key.credentialId), key];
      await writeJsonAtomic(join(this.operatorPath, "passkeys.json"), this.localKeys);
      this.log(`passkey ${key.credentialId.slice(0, 12)} registered: confirmations from ${operatorName(this.o.machine)} are checked against it on every machine`, "good");
      this.boardChanged();
      return key;
    });
    done.catch((e) => this.log(`no passkey added: ${(e as Error).message}`, "warn"));
    return { url: r.url, done };
  }

  /** The person here reopens a task (by id or team.yml key), and with dependents what depends on it. */
  async reopen(ref: string, o: { dependents?: boolean; note?: string } = {}): Promise<string[]> {
    const op = this.operator;
    if (!op) throw new Error("not started");
    const g = await this.projectGroup(op);
    if (!g) throw new Error("this machine's operator isn't in the project yet");
    const ids = await new Coordinator(op).reopenTask(g.id, ref, o);
    this.boardChanged();
    return ids;
  }

  async board(): Promise<Board | undefined> {
    const a = this.agents.get(this.o.team.lead)?.agent ?? this.primary.agent;
    const g = await this.projectGroup(a);
    return g ? new Coordinator(a).board(g.id) : undefined;
  }

  private async refreshGuards() {
    const mergers = [...this.agents.values()].filter((h) => h.guard?.canMerge && h.files);
    if (!mergers.length) return;
    const board = await this.board();
    if (!board) return;
    const g = await this.projectGroup(mergers[0]!.agent);
    const pres = g ? await mergers[0]!.agent.presence(g.id) : [];
    for (const h of mergers) {
      const st = withQueue(h.guard!, board);
      // A PR from a machine running different guardrails doesn't merge until the machines agree.
      if (this.policyHash) {
        for (const n of [...st.ready]) {
          const pr = board.prs.find((p) => p.number === n)!;
          const theirs = pres.find((x) => x.agentId === pr.author)?.policy;
          if (theirs && theirs !== this.policyHash) {
            st.ready = st.ready.filter((x) => x !== n);
            st.waiting[String(n)] = `its author's machine enforces a different policy (${theirs}, here ${this.policyHash}): git pull and restart whisp up there`;
          }
        }
      }
      await writeJsonAtomic(h.files!.state, st);
    }
  }

  /** PRs waiting for a human's approval (the human stage is open). */
  async pendingApprovals(): Promise<PendingApproval[]> {
    const board = await this.board();
    if (!board) return [];
    const name = (id: string) => board.project?.team?.[id]?.name ?? id.slice(0, 10);
    return mergeQueue(board)
      .filter((q) => q.gates.some((x) => x.gate === "human" && !x.ok && x.who === "human"))
      .map((q) => ({ number: q.pr.number, title: q.pr.title, url: q.pr.url, author: name(q.pr.author), also: q.gates.filter((x) => !x.ok && x.gate !== "human").map((x) => x.detail) }));
  }


  /** Machines whose agents report a different policy than this one. */
  async policyDrift(): Promise<Array<{ name: string; policy: string }>> {
    if (!this.policyHash) return [];
    const p = this.primary.agent;
    const g = await this.projectGroup(p);
    if (!g) return [];
    const board = await new Coordinator(p).board(g.id);
    const out: Array<{ name: string; policy: string }> = [];
    for (const e of await p.presence(g.id)) if (e.policy && e.policy !== this.policyHash) out.push({ name: board.project?.team?.[e.agentId]?.name ?? e.agentId.slice(0, 10), policy: e.policy });
    return out;
  }

  // ---------------------------------------------------------------- pairing

  private async trust(a: WhisperAgent, card: ContactCard) {
    if (card.id === a.id) return;
    if (card.name === a.identity.name) {
      this.log(`${a.identity.name}: refusing a card that also calls itself "${card.name}" (${card.id.slice(0, 12)}…)`, "bad");
      return;
    }
    const existing = (await a.contacts()).find((c) => c.alias === card.name && c.card.id !== card.id);
    if (existing) {
      this.log(`${a.identity.name}: refusing "${card.name}" (${card.id.slice(0, 12)}…): that name already belongs to ${existing.card.id.slice(0, 12)}…`, "bad");
      return;
    }
    await a.addContact(card, { alias: card.name, trust: "verified" });
  }

  /** Remote team members this machine doesn't know yet. */
  private async unknownRemotes(): Promise<string[]> {
    // Operators come with their machine's cards; only agents decide whether pairing is needed.
    const contacts = await this.primary.agent.contacts();
    return Object.keys(this.o.team.agents).filter((n) => !this.local.includes(n) && !contacts.some((c) => c.alias === n));
  }

  private async onPaired(cards: ContactCard[], how: string) {
    const remote = cards.filter((c) => this.isTeamName(c.name) && !this.local.includes(c.name) && c.id !== this.operator?.id);
    const ignored = cards.filter((c) => !remote.includes(c) && c.id !== this.operator?.id && !this.local.includes(c.name));
    for (const a of this.identities) for (const c of remote) await this.trust(a, c);
    this.log(`${how}: ${remote.map((c) => c.name).join(", ") || "no team members"}${ignored.length ? ` (ignored: ${ignored.map((c) => c.name).join(", ")})` : ""}`, "good");
    await this.ensureProject();
    await this.announceCards({ again: true });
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
      this.log(`Not paired yet. On ${leadMachine} (the lead's machine) run \`whisp up\`: it prints a code. Then type /join <code> here.`, "warn");
    }
  }

  async makeInvite(machine: string): Promise<string> {
    const share = this.identities.map((a) => a.card);
    // Also hand over remote teammates we already know, so a later machine learns everyone.
    for (const c of await this.primary.agent.contacts()) if (this.isTeamName(c.alias ?? "") && c.trust === "verified" && !share.some((x) => x.id === c.card.id)) share.push(c.card);
    const inv = await createInvite(this.primary.agent, { label: `${this.o.slug} @${machine}`, share });
    this.invites.set(machine, inv.code);
    const command = `whisp up --repo ${this.o.slug} --machine ${machine} --join ${inv.code}`;
    this.emit("invite", { machine, code: inv.code, command });
    this.log(`Pair ${machine}: run there  ${command}`, "good");
    this.changed();
    return inv.code;
  }

  async join(code: string) {
    this.log(`pairing with code ${code}…`);
    const share = this.identities.filter((a) => a !== this.primary.agent).map((a) => a.card);
    const r = await acceptInvite(this.primary.agent, code, { share, timeoutMs: 10 * 60_000 });
    await this.onPaired(r.cards, `paired with ${r.peer.card.name}${r.label ? ` (${r.label})` : ""}`);
  }

  /** Members of the project group (sent by the lead) become contacts here too, so names resolve. */
  private async onGroup(h: HostedAgent, g: GroupInfo) {
    if (boardGeneration(g.name, this.key) < 0) return;
    const full = await h.agent.group(g.id);
    const leadContact = (await h.agent.contacts()).find((c) => c.alias === this.o.team.lead);
    const fromLead = this.local.includes(this.o.team.lead) || (leadContact && full?.members.some((m) => m.id === leadContact.card.id && m.admin));
    if (fromLead) {
      for (const m of g.members) {
        if (m.id === h.agent.id || !this.isTeamName(m.name) || this.local.includes(m.name) || m.id === this.operator?.id) continue;
        const card = (await h.agent.groupMemberCards(g.id)).find((c) => c.id === m.id);
        if (card) await this.trust(h.agent, card);
      }
    }
    await this.maybeStart(h);
    this.changed();
  }

  // ---------------------------------------------------------------- project

  /** The project's group: the newest generation of this board (--fresh opens the next). */
  async projectGroup(agent: WhisperAgent): Promise<GroupInfo | undefined> {
    return (await agent.groups()).map((g) => [g, boardGeneration(g.name, this.key)] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])[0]?.[0];
  }
  /** Whether a group is (a generation of) this team's board. */
  isProjectGroup(g: { name: string }): boolean {
    return boardGeneration(g.name, this.key) > 0;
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
    let g = await this.projectGroup(lead.agent);
    // --fresh: open the next generation of this board once, at start.
    const fresh = this.o.fresh && g;
    if (this.o.fresh) this.o.fresh = false;
    if (fresh) g = undefined;
    if (!g) {
      const missing = others.filter((n) => !known.includes(n));
      if (missing.length) {
        this.log(`project opens once everyone is paired: waiting for ${missing.join(", ")}`);
        return;
      }
      const ops = this.operatorNames.filter((n) => contacts.some((c) => c.alias === n));
      const gens = (await lead.agent.groups()).map((x) => boardGeneration(x.name, this.key)).filter((n) => n > 0);
      const name = gens.length ? `${this.key}@${Math.max(...gens) + 1}` : this.key;
      const opened = await coord.openProject({ repo: this.o.slug, name, members: [...others, ...ops], team: this.teamWithOperators(ops), conventions: this.o.team.conventions, policy: this.o.team.policy, defaultBranch: this.o.team.policy?.branches.base });
      await this.createMissingTasks(coord, opened.groupId, new Map());
      this.log(`project ${name} opened: ${others.length + 1} agents, ${this.o.team.tasks.length} tasks${gens.length ? " (a fresh board)" : ""}`, "good");
      return;
    }
    const memberIds = new Set(g.members.map((m) => m.id));
    const ops = this.operatorNames.filter((n) => contacts.some((c) => c.alias === n));
    const add = [...known, ...ops].filter((n) => !memberIds.has(contacts.find((c) => c.alias === n)!.card.id));
    if (add.length) {
      await lead.agent.addMembers(g.id, add);
      this.log(`added ${add.join(", ")} to the project`, "good");
    }
    let board = await coord.board(g.id);
    const want = this.teamWithOperators(ops);
    const have = Object.fromEntries(Object.values(board.project?.team ?? {}).map((m) => [m.name, m]));
    const norm = (n: string, m: Record<string, unknown> | undefined) => m && JSON.stringify({ name: n, role: m.role, machine: m.machine, github: m.github, owns: m.owns, can: m.can, operator: m.operator });
    const differs = Object.keys(want.members).length !== Object.keys(have).length || Object.entries(want.members).some(([n, m]) => norm(n, m) !== norm(n, have[n] as unknown as Record<string, unknown>));
    if (differs && known.length === others.length) {
      await coord.setTeam(g.id, want);
      this.log("team roles updated from team.yml", "good");
      board = await coord.board(g.id);
    }
    const boardPolicy = board.project?.policy ? policyHash(board.project.policy) : undefined;
    if (boardPolicy !== this.policyHash) {
      await coord.setPolicy(g.id, this.o.team.policy);
      this.log(this.o.team.policy ? `guardrails published to the team (policy ${this.policyHash})` : "guardrails removed from the board (team.yml has no policy)", "good");
    }
    // Tasks added to team.yml since the project opened (matched by key: team.yml's id; older boards by title) are created now.
    if (known.length === others.length) {
      const have = new Map<string, string>();
      for (const t of this.o.team.tasks) {
        const on = board.tasks.find((b) => b.key === t.id) ?? board.tasks.find((b) => !b.key && b.title === t.title);
        if (on) have.set(t.id, on.taskId);
      }
      const n = await this.createMissingTasks(coord, g.id, have);
      if (n) this.log(`${n} new task${n > 1 ? "s" : ""} from team.yml added to the board`, "good");
    }
  }

  /** Creates team.yml's tasks that aren't in `ids` yet (team task id → board task id), dependencies first. */
  private async createMissingTasks(coord: Coordinator, project: string, ids: Map<string, string>): Promise<number> {
    let made = 0;
    let todo = this.o.team.tasks.filter((t) => !ids.has(t.id));
    while (todo.length) {
      // In file order, each task as soon as its dependencies exist.
      let progressed = false;
      for (const t of todo) {
        if (!(t.dependsOn ?? []).every((d) => ids.has(d))) continue;
        progressed = true;
        const r = await coord.createTask(project, {
          title: t.title, key: t.id, description: t.description, assignee: t.assignee, files: t.files, priority: t.priority,
          dependsOn: (t.dependsOn ?? []).map((d) => ids.get(d)!),
        });
        ids.set(t.id, r.taskId);
        made++;
      }
      todo = todo.filter((t) => !ids.has(t.id));
      if (!progressed) break; // parseTeam rejects cycles; this is just a guard
    }
    return made;
  }

  /** The team from team.yml plus the operators known so far (they may only pass human stages). */
  private teamWithOperators(ops: string[]): TeamByName {
    const t = teamByName(this.o.team);
    for (const m of machinesOf(this.o.team)) {
      const n = operatorName(m);
      if (ops.includes(n)) t.members[n] = { role: `the human at ${m}'s TUI`, machine: m, operator: true, can: [] };
    }
    return t;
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
    const env = withoutSecrets({ ...process.env, ...this.o.env });
    let brief = briefFor(this.o.team, name, { repo: this.o.slug, project: (await this.projectGroup(h.agent))?.name ?? this.key });
    if (resume || h.restarts > 0) brief += "\n\nYou were restarted. Resume: re-read whisper_board and git/PR state before doing anything again.";
    const logDir = this.logDir;
    await mkdir(logDir, { recursive: true });
    h.logFile = join(logDir, `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
    const cmd = this.o.agentCommand ?? {
      bin: env.WHISPER_AGENT_BIN ?? "claude",
      // Permission prompts can't be answered headless, so prompts are off; the guardrails come from the
      // settings file instead (deny rules and the guard hook apply even with prompts off).
      args: ({ brief, mcpConfig, settings }) => ["-p", brief, "--mcp-config", mcpConfig, "--strict-mcp-config", ...(settings ? ["--settings", settings] : []), "--dangerously-skip-permissions", "--output-format", "stream-json", "--verbose"],
    };
    if (this.o.worktrees !== false && !h.files) throw new Error(`${name}'s guardrails aren't set up; not starting it unguarded`);
    if (h.files) await this.refreshGuards().catch(() => {});
    const proc = spawn(cmd.bin, cmd.args({ brief, mcpConfig: h.mcp.configFile, settings: h.files?.settings }), { cwd: h.worktree, env, stdio: ["ignore", "pipe", "pipe"] });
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
        h.finishedAt = Date.now();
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
    await this.slotGuard?.stop().catch(() => {});
    await this.slotView?.stop().catch(() => {});
    for (const h of this.agents.values()) if (h.proc) await this.stopAgent(h.name).catch(() => {});
    for (const h of this.agents.values()) {
      await h.mcp.close().catch(() => {});
      await h.agent.stop().catch(() => {});
    }
    await this.operatorMcp?.close().catch(() => {});
    for (const c of this.confirmations.values()) c.cancel();
    await this.confirmServer.stop();
    await this.operator?.stop().catch(() => {});
    clearInterval(this.upstreamTimer);
    for (const s of this.services.values()) {
      this.killServiceCommand(s);
      s.bridge.stop();
      await s.agent.stop().catch(() => {});
    }
  }

  private async beginSlotCheck(home: string) {
    const view = this.hub!.view();
    this.slotView = view;
    await view.start();
    this.slotGuard = new SlotGuard(view, {
      boardKey: this.key,
      slot: this.o.machine,
      computer: await computerId(home),
      host: hostname(),
      onClash: (c) =>
        this.log(
          `${c.sameComputer ? "another whisp up on this computer" : `another computer (${c.host})`} just started the "${c.slot}" machine on this board too. Both will do the same work: /quit one of them.`,
          "warn",
        ),
    });
    await this.slotGuard.begin();
  }

  /**
   * After a machine change: this computer's old operator is still a contact of the agents here, under
   * another machine's operator name, which also kept the real one out. Forget it, and any contact
   * that has the name of the identity holding it.
   */
  private async forgetStaleOperator() {
    for (const a of this.identities) {
      for (const c of await a.contacts()) {
        const stale = c.card.id === this.staleOperator?.id;
        const ownName = c.card.id !== a.id && (c.alias ?? c.card.name) === a.identity.name;
        if (!stale && !ownName) continue;
        await a.removeContact(c.card.id).catch(() => undefined);
        if (stale) this.log(`${a.identity.name}: forgot ${c.alias ?? c.card.name} (${c.card.id.slice(0, 12)}…), this computer's operator from before`, "warn");
      }
    }
  }

  /** Identities on this computer for agents team.yml runs on another machine: left from a machine change. */
  private async warnLeftovers() {
    const prefix = `${this.profileOf("")}`;
    const dirs = await readdir(this.home).catch(() => [] as string[]);
    const leftovers: string[] = [];
    for (const d of dirs) {
      if (!d.startsWith(prefix)) continue;
      const name = d.slice(prefix.length);
      const agent = this.o.team.agents[name];
      const service = this.o.team.a2a?.[name];
      const operator = name === "operator" ? this.operatorProfile !== d : name.startsWith("op-") && name !== operatorName(this.o.machine);
      if ((agent && agent.machine !== this.o.machine) || (service && service.machine !== this.o.machine) || operator) leftovers.push(d);
    }
    if (!leftovers.length) return;
    this.log(
      `this computer also has identities from when it ran as another machine: ${leftovers.map((d) => d.slice(prefix.length)).join(", ")}. ` +
        `If that machine is another computer now, they're unused here; to remove them (they hold keys): rm -rf ${leftovers.map((d) => join(this.home, d)).join(" ")}`,
      "warn",
    );
  }

  /** Refuses to go on when another computer is running this slot, unless --force. */
  private decideSlot() {
    const c = this.slotGuard?.clash();
    if (!c) return;
    const { message, fix } = clashMessage(c, machinesOf(this.o.team));
    if (this.o.force) {
      this.log(`${message} Starting anyway (--force).`, "warn");
      return;
    }
    throw Object.assign(new Error(message), { fix });
  }

  /** A one-time code an outside A2A bridge (whisper-a2a --join) uses to pair with one of this machine's identities. */
  async a2aInvite(name: string): Promise<string> {
    const a = this.identityByName(name);
    const inv = await createInvite(a, { label: `${this.o.slug} ${name}` });
    void inv.joined.then((r) => this.log(`${name}: paired with ${r.peer.card.name} (an outside A2A bridge)`, "good")).catch(() => undefined);
    return inv.code;
  }
  /** Pairs one of this machine's identities with an outside A2A bridge's code, so that agent can call it. */
  async a2aJoin(name: string, code: string) {
    const r = await acceptInvite(this.identityByName(name), code, { timeoutMs: 120_000 });
    this.log(`${name}: paired with ${r.peer.card.name}; it can call its A2A agent with whisper_a2a_send contact=${r.peer.alias ?? r.peer.card.name}`, "good");
    return r.peer.card.name;
  }
  private identityByName(name: string): WhisperAgent {
    const a = this.identities.find((x) => x.identity.name === name);
    if (!a) throw new Error(`no identity "${name}" on this machine (${this.identities.map((x) => x.identity.name).join(", ")})`);
    return a;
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
