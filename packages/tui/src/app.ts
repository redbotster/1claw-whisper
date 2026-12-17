import { emitKeypressEvents } from "node:readline";
import { execFile } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprint } from "@1claw/whisper-core";
import { Coordinator, type Board, type StoredMessage, type WhisperAgent, type WireEvent } from "@1claw/whisper-sdk";
import { readFile, writeFile } from "node:fs/promises";
import { renderFrame, type FrameState, type Line, type Style } from "./render.js";
import type { TeamHost } from "./host.js";
import type { A2AEndpoint } from "./a2a.js";
import type { UpdateInfo } from "./upgrade.js";

const HELP = [
  "/card                      show + copy your contact card",
  "/add <card> [alias]        add a contact (then talk to them)",
  "/to <alias|id>             talk to a contact      /who  list contacts",
  "/group <name> <who...>     new encrypted group    /g <name|repo>  talk in a group   /groups",
  "/project <owner/repo> <who...>   open a repo project (group + board)",
  "/board                     toggle board (also Tab)",
  "/left  (or Ctrl-E)         left pane: ciphertext on the wire ⇄ decrypted messages",
  "/task <title>              add a task             /accept <taskId>   take a task",
  "/claim <path...>           claim files/dirs       /release           release your claims",
  "/done <taskId> <summary>   complete a task (add a PR URL in the summary)",
  "/mcp                       connect a coding agent (Claude Code etc.) to this identity",
  "/a2a                       Google A2A: your endpoint, what you expose, recent calls",
  "/a2a expose <url> [verified|any|names]   serve an A2A agent to your contacts      /a2a off  stop",
  "/a2a agents                your contacts' A2A agents     /a2a send <contact> <text>  give one a task",
  "/a2a invite  /a2a join <code>   pair with a whisper-a2a bridge (whisper-a2a --join / --invite)",
  "/raw                       also show other agents' traffic in our shared inbox bucket",
  "/upgrade [force]           pull the latest Whisper, rebuild, and restart in place (identity and contacts kept);",
  "                           force: rebuild and restart even with nothing to pull or with local changes (left alone)",
  "/restart                   restart into the build on disk (agents resume where they were)",
  "/quit",
];

const HOST_HELP = [
  "whisper up: this TUI runs this machine's agents. Tab cycles messages → board → agents.",
  "/agents                    the team: who's online, what each is doing     /view <name>  show an agent's output",
  "/agent start|stop|restart <name>   control a local agent                  /logs <name>  its log file",
  "/invite [machine]          a new pairing code for another machine         /join <code>  pair with the lead's machine",
  "/approve <pr> [note]       pass a PR's human stage (you, not an agent)     /reject <pr> <why>  send it back",
  "/policy                    the guardrails this machine enforces, and any problems with them",
  "/decide [n] [answer]       questions the agents asked you: list them, or answer one (a, b… picks an option)",
  "/passkey [add]             your passkeys: add one, so you can confirm answers and approvals from any client",
  "/confirm [cancel <n>]      what waits for your passkey or 1Claw confirmation; cancel one (nothing is sent)",
  "/reopen <task> [--deps]    open a finished task again (its team.yml id or task id), --deps: and what depends on it",
  "/reload                    git pull and apply team.yml now: new tasks, guardrails, A2A services (no restart)",
  "/summary                   the current run's summary (rebuilt from the board once every task is done; also: whisper watch --summary)",
  "/a2a allow <name>          run an A2A service's command from team.yml on this machine (asked once per command)",
  "/a2a invite [name]         a code an outside whisper-a2a bridge joins to call a2a: services (or name)",
  "/a2a join <code> [agent]   let a local agent (default: this machine's first) call an outside A2A agent",
  "Messages you type go from this machine's first agent (the lead, if it runs here).",
  "",
];

export interface TuiOptions {
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  /** An MCP endpoint serving this same agent, so coding agents can attach. */
  mcp?: {
    url: string;
    sessions: () => number;
    onChange: (fn: (sessions: number) => void) => void;
    token?: string;
    profile?: string;
    /** Where the MCP client config was written. */
    configFile?: string;
    /** The Whisper checkout, for the `pnpm agent` hint. */
    whisperDir?: string;
  };
  /** whisper up: this process hosts several agents of a team; `agent` is the primary one. */
  host?: TeamHost;
  /** The local A2A endpoint (Google's Agent2Agent protocol): this identity's (or, in whisper up, the operator's). */
  a2a?: A2AEndpoint;
  /** Where Up/Down command history is kept across restarts (only /commands). */
  historyFile?: string;
  /** Self-upgrade for a git checkout. */
  upgrade?: {
    dir: string;
    check: () => Promise<UpdateInfo | undefined>;
    apply: (onLine: (text: string) => void, force?: boolean) => Promise<{ from: string; to: string; rebuilt?: boolean }>;
    /** True when a supervisor will start the new build after we exit. */
    canRestart: boolean;
  };
}

async function readHistory(f: string): Promise<string[]> {
  return (await readFile(f, "utf8").catch(() => "")).split("\n").filter(Boolean);
}
async function saveHistory(f: string, lines: string[]) {
  await writeFile(f, `${lines.join("\n")}\n`, { mode: 0o600 }).catch(() => undefined);
}

/** How the TUI ended: the user quit, or it should be started again (after /upgrade). */
export type TuiOutcome = "quit" | "restart";

export async function runTui(agent: WhisperAgent, o: TuiOptions = {}): Promise<TuiOutcome> {
  const stdin = o.stdin ?? process.stdin;
  const stdout = o.stdout ?? process.stdout;
  const coord = new Coordinator(agent);
  const names = new Map<string, string>();
  const seqByMsg = new Map<string, number>();
  let target: { kind: "dm" | "group"; id: string } | undefined;
  let board: Board | undefined;
  let quit!: () => void;
  let outcome: TuiOutcome = "quit";
  const done = new Promise<void>((r) => (quit = r));

  const refreshNames = async () => {
    for (const c of await agent.contacts()) names.set(c.card.id, c.alias ?? c.card.name);
    for (const g of await agent.groups()) names.set(`group:${g.id}`, g.name);
  };
  await refreshNames();

  const host = o.host;
  const hosted = host ? [...host.agents.values()].map((h) => h.agent) : [agent];
  let viewing: string | undefined = host ? host.local[0] : undefined;
  let displaySeq = 0;
  const st: FrameState = {
    header: { name: host ? `${host.local.join("+")} @${host.o.machine}` : agent.identity.name, id: agent.id, fingerprint: agent.fingerprint, transport: "", target: "nobody yet (/add or /to)" },
    rows: [],
    showNoise: false,
    view: "split",
    scroll: 0,
    notices: [],
    input: "",
    names: (id) => names.get(id) ?? `${id.replace(/^group:/, "").slice(0, 10)}…`,
    seqOf: (id) => seqByMsg.get(id),
    selfId: agent.id,
    selfIds: host ? new Set(hosted.map((a) => a.id)) : undefined,
  };
  if (host) for (const a of hosted) names.set(a.id, a.identity.name);

  // ---------------------------------------------------------------- agents view (whisper up)
  const STATE_STYLE: Record<string, Style> = { running: "green", done: "cyan", waiting: "yellow", starting: "yellow", failed: "red", stopped: "gray" };
  const ago = (ms?: number) => {
    if (!ms) return "";
    const s = Math.round((Date.now() - ms) / 1000);
    return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
  };
  const announced = new Set<string>();
  const refreshAgents = async () => {
    if (!host) return;
    const roster = await host.roster();
    st.header.target = roster.map((r) => `${r.name}${r.status && r.status !== "offline" && (r.local || Date.now() - (r.at ?? 0) < 180_000) ? "●" : "○"}`).join(" ") + (target ? `  to: ${target.kind === "dm" ? st.names(target.id) : `#${st.names(`group:${target.id}`)}`}` : "");
    const lines: Line[] = [[["TEAM ", "bold"], [host.o.slug, "cyan"], [`  lead ${host.team.lead} · this machine: ${host.o.machine}`, "gray"]], [["", ""]]];
    for (const r of roster) {
      const fresh = r.at && Date.now() - r.at < 180_000;
      const st2 = r.local ? (r.state ?? "") : !r.status ? "not seen" : r.status === "offline" ? "offline" : fresh ? r.status : `quiet ${ago(r.at)}`;
      const h = host.agents.get(r.name);
      lines.push([
        [r.name === viewing ? "▸ " : "  ", "cyan"],
        [r.name.padEnd(10), "bold"],
        [`${r.machine.padEnd(9)} `, "gray"],
        [st2.padEnd(10), r.local ? (STATE_STYLE[r.state ?? ""] ?? "") : fresh && r.status !== "offline" ? "green" : "gray"],
        [r.activity ? ` ${r.activity}` : h?.why ? ` ${h.why}` : "", h?.state === "failed" ? "red" : ""],
      ]);
    }
    const pend = await host.pendingApprovals().catch(() => []);
    for (const p of pend) {
      const key = `${p.number}`;
      if (!announced.has(key)) {
        announced.add(key);
        notice(`⚑ PR #${p.number} by ${p.author} needs your approval: /approve ${p.number} (or /reject ${p.number} <why>)${p.url ? `  ${p.url}` : ""}`, "cyan");
      }
    }
    for (const k of [...announced]) if (!pend.some((p) => `${p.number}` === k)) announced.delete(k);
    if (pend.length) {
      lines.push([["", ""]], [["NEEDS YOUR APPROVAL", "bold"]]);
      for (const p of pend) lines.push([[` #${p.number} `, "cyan"], [`${p.title ?? ""} by ${p.author}`, ""], [p.also.length ? `  (also waiting for ${p.also.join("; ")})` : "  (everything else passed)", "gray"], [`  /approve ${p.number}`, "cyan"]]);
    }
    const waiting = [...host.confirmations.values()];
    if (waiting.length) {
      lines.push([["", ""]], [["WAITING FOR YOUR CONFIRMATION", "bold"], ["  (nothing is sent until you confirm; /confirm cancel <n>)", "gray"]]);
      waiting.forEach((c, i) => lines.push([[` ${i + 1}. `, "cyan"], [c.title, ""], [c.via === "passkey" ? `  passkey: ${c.url}` : `  in 1Claw${c.approvalId ? ` (${c.approvalId})` : ""}`, "gray"], [c.from === "remote" ? "  asked from your assistant or a script" : "", "yellow"]]));
    }
    const open = (await host.decisions().catch(() => [])).map((d, i) => ({ d, i })).filter(({ d }) => !d.answer);
    if (open.length) {
      lines.push([["", ""]], [["QUESTIONS FOR YOU", "bold"], ["  (answers bind the team)", "gray"]]);
      for (const { d, i } of open) {
        lines.push([[` ${i + 1}. `, "cyan"], [d.question, ""], [`  /decide ${i + 1} …`, "cyan"]]);
        if (d.options?.length) lines.push([["    ", ""], [d.options.map((x, j) => `${String.fromCharCode(97 + j)}) ${x}`).join("   "), "gray"]]);
      }
    }
    const svcs = Object.entries(host.team.a2a ?? {});
    if (svcs.length) {
      lines.push([["", ""]], [["A2A AGENTS", "bold"], ["  (team.yml a2a:; agents call them with whisper_a2a_send)", "gray"]]);
      for (const [n, spec] of svcs) {
        const here = host.services.get(n);
        lines.push([
          ["  ", ""],
          [n.padEnd(10), "bold"],
          [`${spec.machine.padEnd(9)} `, "gray"],
          [here ? `${spec.url}  ` : "served elsewhere  ", here ? "" : "gray"],
          [here ? `${here.calls} call${here.calls === 1 ? "" : "s"}${here.last ? `, last by ${here.last.by} ${ago(here.last.at)} ago` : ""}` : "", "gray"],
          [here?.why ? `  ${here.why}` : "", "yellow"],
        ]);
      }
    }
    if (host.issues.length) {
      lines.push([["", ""]], [["GUARDRAIL PROBLEMS", "bold"]]);
      for (const i of host.issues.slice(-4)) lines.push([[` ! ${i}`, "yellow"]]);
    }
    const v = viewing && host.agents.get(viewing);
    if (v) {
      lines.push([["", ""]], [[`OUTPUT ${v.name}`, "bold"], [`  ${v.logFile ? v.logFile.replace(/.*\.whisper\//, ".whisper/") : ""}`, "gray"]]);
      for (const l of v.lines.slice(-200)) lines.push([[` ${l}`, l.startsWith("💬") ? "" : l.startsWith("→") ? "gray" : l.startsWith("!") || l.startsWith("failed") ? "red" : "yellow"]]);
    }
    const invites = [...host.invites.entries()];
    if (invites.length) {
      lines.push([["", ""]], [["PAIRING", "bold"]]);
      for (const [m, code] of invites) lines.push([[` ${m}: `, "gray"], [`whisper up --repo ${host.o.slug} --machine ${m} --join ${code}`, "cyan"]]);
    }
    // Keep the bottom (newest output) in view.
    const room = Math.max(5, (stdout.rows || 30) - 6);
    st.agentsPanel = lines.length > room ? [...lines.slice(0, roster.length + 2), [["  …", "gray"]], ...lines.slice(-(room - roster.length - 3))] : lines;
    draw();
  };

  // ---------------------------------------------------------------- drawing
  let alt = false;
  let pending = false;
  const draw = () => {
    if (pending || !alt) return;
    pending = true;
    setImmediate(() => {
      pending = false;
      if (!alt) return;
      const t = agent.status().transports.map((x) => `${x.name}${x.connected ? "" : " (offline)"}`).join(",");
      const n = o.mcp?.sessions() ?? 0;
      st.header.transport = o.mcp ? `${t} · MCP ${n ? `${n} agent${n > 1 ? "s" : ""} attached` : "ready"}` : t;
      st.board = board;
      const frame = renderFrame(st, stdout.columns || 100, stdout.rows || 30);
      stdout.write(`\x1b[H${frame.join("\r\n")}`);
    });
  };
  const enterAlt = () => {
    stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J");
    alt = true;
    draw();
  };
  const leaveAlt = () => {
    alt = false;
    stdout.write("\x1b[?25h\x1b[?1049l");
  };
  const notice = (text: string, style: Style = "") => {
    st.notices.push({ text, style });
    if (st.notices.length > 20) st.notices.shift();
    draw();
  };

  const refreshBoard = async () => {
    if (target?.kind !== "group") {
      board = undefined;
      return draw();
    }
    board = await coord.board(target.id).catch(() => undefined);
    draw();
  };

  const setTarget = (t: typeof target) => {
    target = t;
    st.header.target = !t ? "nobody" : t.kind === "dm" ? st.names(t.id) : `#${st.names(`group:${t.id}`)}`;
    void refreshBoard();
    if (host) void refreshAgents();
  };

  // ---------------------------------------------------------------- agent events
  const onWire = (ev: WireEvent) => {
      // One numbering for replayed history and live traffic (and, in whisper up, every hosted identity).
      ev = { ...ev, seq: ++displaySeq };
      if (ev.messageId && !seqByMsg.has(ev.messageId)) seqByMsg.set(ev.messageId, ev.seq);
      st.rows.push(ev);
      if (st.rows.length > 1000) st.rows.splice(0, st.rows.length - 1000);
      if (ev.message?.to.kind === "group" && target?.kind === "group" && ev.message.to.id === target.id) void refreshBoard();
      draw();
  };
  // ---------------------------------------------------------------- history
  // Earlier messages from the identities' encrypted stores, so a restart doesn't start from a blank screen.
  const HISTORY_ROWS = 200;
  {
    const seen = new Set<string>();
    const earlier: StoredMessage[] = [];
    for (const a of hosted) {
      for (const m of await a.messages({ limit: HISTORY_ROWS }).catch(() => [] as StoredMessage[])) {
        // Tunnel traffic and housekeeping aren't conversation.
        if (seen.has(m.message.id) || m.message.type.startsWith("a2a.http.") || m.message.type === "team.cards") continue;
        seen.add(m.message.id);
        earlier.push(m);
      }
    }
    earlier.sort((x, y) => x.message.ts - y.message.ts);
    for (const m of earlier.slice(-HISTORY_ROWS)) {
      const seq = ++displaySeq;
      seqByMsg.set(m.message.id, seq);
      st.rows.push({ seq, direction: m.direction, topic: "", bytes: new Uint8Array(), at: m.message.ts, kind: m.message.to.kind === "group" ? "group" : "dm", outcome: m.direction === "out" ? "sent" : "decrypted", messageId: m.message.id, message: m.message, ...(m.via ? { via: m.via } : {}), history: true });
    }
    if (earlier.length) st.notices.push({ text: `${Math.min(earlier.length, HISTORY_ROWS)} earlier message(s) from the encrypted store. PgUp to scroll back.`, style: "gray" });
  }
  // Commands typed before (only /commands are kept on disk: what you write to people stays in the encrypted store).
  const inputHistory: string[] = o.historyFile ? await readHistory(o.historyFile) : [];
  let historyAt = inputHistory.length;
  let draft = "";
  const remember = (line: string) => {
    if (/^\/(quit|exit)\b/.test(line)) return; // recalling it by accident would end the session
    if (inputHistory.at(-1) !== line) inputHistory.push(line);
    if (inputHistory.length > 500) inputHistory.splice(0, inputHistory.length - 500);
    historyAt = inputHistory.length;
    if (o.historyFile && line.startsWith("/")) void saveHistory(o.historyFile, inputHistory.filter((l) => l.startsWith("/")).slice(-200));
  };

  const offs = [
    ...hosted.map((a) => a.on("wire", onWire)),
    agent.on("contact", () => void refreshNames().then(draw)),
    agent.on("delivered", (d) => {
      if (d.attempts > 0) notice(`queued message delivered to ${st.names(d.to)} after ${Math.round(d.afterMs / 1000)} s`, "green");
    }),
    agent.on("history", (h) => {
      notice(`caught up: ${h.added} earlier message(s) in #${st.names(`group:${h.groupId}`)} from ${st.names(h.from)}, signatures verified`, "magenta");
      void refreshBoard();
    }),
    agent.on("group", (g, change) => {
      void refreshNames().then(() => {
        notice(`group ${change}: ${g.name} (${g.members.length} members, key epoch ${g.epoch})`, "magenta");
        if (change === "joined" && (!target || (host && g.name === host.o.slug))) setTarget({ kind: "group", id: g.id });
      });
    }),
  ];

  if (host) {
    const onLog = (text: string, level: string) => notice(text, level === "good" ? "green" : level === "warn" ? "yellow" : level === "bad" ? "red" : "gray");
    let pendingRefresh = false;
    const onChange = () => {
      if (pendingRefresh) return;
      pendingRefresh = true;
      setTimeout(() => {
        pendingRefresh = false;
        void refreshAgents();
      }, 150);
    };
    const onInvite = (i: { machine: string; command: string }) => {
      void copy(i.command).then((c) => notice(`Pair ${i.machine}: run there  ${i.command}${c ? "  (copied)" : ""}`, "cyan"));
    };
    host.on("log", onLog);
    host.on("change", onChange);
    host.on("invite", onInvite);
    offs.push(() => host.off("log", onLog), () => host.off("change", onChange), () => host.off("invite", onInvite));
    const tick = setInterval(onChange, 5000);
    tick.unref?.();
    offs.push(() => clearInterval(tick));
  }

  o.mcp?.onChange((n) => notice(n ? `a coding agent attached over MCP (${n} session${n > 1 ? "s" : ""}): its traffic shows up here` : "coding agent detached", "magenta"));

  // ---------------------------------------------------------------- commands
  const showCard = async () => {
    leaveAlt();
    const card = agent.cardString;
    const copied = await new Promise<boolean>((r) => {
      if (process.platform !== "darwin") return r(false);
      const p = execFile("pbcopy", (e) => r(!e));
      p.stdin?.end(card);
    });
    stdout.write(`\nYour contact card${copied ? " (copied to clipboard)" : ""}. Paste it on the other machine with /add <card> <alias>:\n\n${card}\n\nfingerprint ${agent.fingerprint}\n\nPress Enter to return.`);
    await new Promise<void>((r) => stdin.once("keypress", (_s: string, k: { name?: string }) => (k?.name === "return" ? r() : r())));
    enterAlt();
  };

  const copy = (text: string) =>
    new Promise<boolean>((r) => {
      if (process.platform !== "darwin") return r(false);
      const p = execFile("pbcopy", (e) => r(!e));
      p.stdin?.end(text);
    });

  const showMcp = async () => {
    leaveAlt();
    const m = o.mcp;
    if (!m) {
      stdout.write("\nMCP is off for this TUI (WHISPER_MCP=0). Restart without it to let coding agents attach.\n\nPress Enter to return.");
    } else {
      const profile = m.profile ?? agent.identity.name;
      const add = `claude mcp add --transport http --scope user whisper-${profile} ${m.url} --header "Authorization: Bearer ${m.token ?? "<token>"}"`;
      const copied = await copy(add);
      stdout.write(
        [
          "",
          `Connect a coding agent to this identity ("${agent.identity.name}"). It shares this TUI's contacts and groups,`,
          "and everything it sends or receives shows up here.",
          "",
          "\x1b[1mHeadless agent working on a repo\x1b[0m (recommended: checks gh access, reconnects if this TUI restarts)",
          `  cd <repo> && pnpm -C ${m.whisperDir ?? "<whisper dir>"} agent ${profile}`,
          "",
          `\x1b[1mInteractive Claude Code\x1b[0m (one time: the URL and token stay the same across TUI restarts)${copied ? "  [copied]" : ""}`,
          `  ${add}`,
          "  Then start a NEW claude session: MCP tools load when Claude Code starts.",
          "",
          `\x1b[1mAny other MCP client\x1b[0m: ${m.configFile ?? "mcp.json in the profile folder"}`,
          "",
          "\x1b[33mThe token gives full control of this identity. Keep it on this machine.\x1b[0m",
          "",
          "Press Enter to return.",
        ].join("\n"),
      );
    }
    await new Promise((r) => stdin.once("keypress", r));
    enterAlt();
  };

  // ---------------------------------------------------------------- A2A
  const a2aLocal: Array<{ text: string; at: number }> = [];
  if (o.a2a && !host) {
    // In whisper up the host logs calls; here, say when a contact uses the agent we expose.
    o.a2a.bridge.onCall((c) => {
      const who = names.get(c.peer) ?? `${c.peer.slice(0, 12)}…`;
      const text = `A2A ${c.direction === "in" ? `${who} → your agent` : `you → ${who}`}: ${c.method} ${c.path} ${c.status || "no answer"}${c.error ? ` (${c.error.slice(0, 100)})` : ""}`;
      a2aLocal.push({ text, at: Date.now() });
      if (a2aLocal.length > 20) a2aLocal.shift();
      if (c.direction === "in" && !c.path.startsWith("/.well-known/")) notice(text, c.status >= 400 || !c.status ? "yellow" : "gray");
    });
  }
  const a2aCommand = async (args: string[]) => {
    const a = o.a2a;
    if (!a) throw new Error("A2A is off in this TUI (WHISPER_A2A=0)");
    const { a2aCard, a2aSend, parseAllowArg } = await a2aTools();
    const sub = args[0] ?? "";
    const me = a.agent;
    if (!sub || sub === "status") {
      const svcs = host ? Object.entries(host.team.a2a ?? {}) : [];
      const exposed = a.bridge.exposed;
      const recent = host ? host.a2aCalls.slice(-8).map((c) => `${new Date(c.at).toLocaleTimeString()}  ${c.direction === "in" ? `${c.peerName} → ${c.who}` : `${c.who} → ${c.peerName}`}  ${c.method} ${c.path}  ${c.status || "no answer"}`) : a2aLocal.slice(-8).map((c) => `${new Date(c.at).toLocaleTimeString()}  ${c.text}`);
      leaveAlt();
      return pressEnter(
        [
          "",
          "\x1b[1mA2A (Google's Agent2Agent protocol) over Whisper\x1b[0m",
          "",
          `Your contacts' A2A agents, as normal A2A agents on this machine (calls go out as ${me.identity.name}):`,
          `  ${a.url}/agents/<contact>/          agent card: …/<contact>/.well-known/agent-card.json`,
          `  Authorization: Bearer ${a.token}`,
          `  curl -H "Authorization: Bearer ${a.token}" ${a.url}/agents`,
          "",
          host
            ? svcs.length
              ? ["Served to the team (a2a: in team.yml):", ...svcs.map(([n, sp]) => `  ${n.padEnd(12)} ${sp.machine === host.o.machine ? `${sp.url}, ${host.services.get(n)?.calls ?? 0} calls` : `on ${sp.machine}`}${sp.description ? `  ${sp.description}` : ""}`)].join("\n")
              : "No A2A agents in team.yml. Add an a2a: section (see the README) to serve one to the team."
            : exposed
              ? `You expose ${exposed.url} to ${exposed.allow === "any" ? "any contact" : Array.isArray(exposed.allow) ? exposed.allow.join(", ") : "verified contacts"}.  /a2a off stops it.`
              : "You expose no A2A agent.  /a2a expose <url> serves one to your contacts.",
          "",
          recent.length ? ["Recent calls:", ...recent.map((r) => `  ${r}`)].join("\n") : "No calls yet.",
          "",
          "Outside bridges: whisper-a2a --join <code from /a2a invite>, or /a2a join <code from whisper-a2a --invite>.",
        ].join("\n"),
      );
    }
    if (sub === "allow") {
      if (!host) throw new Error("/a2a allow is for whisper up (team.yml a2a: services with a command)");
      if (!args[1]) throw new Error("usage: /a2a allow <name>");
      const cmd = host.services.get(args[1])?.spec.command;
      notice(`allowed: ${args[1]} runs \`${cmd ?? "?"}\` on this machine from now on (asked again if team.yml changes it)`, "green");
      await host.allowServiceCommand(args[1]);
      return refreshAgents();
    }
    if (sub === "expose") {
      if (!args[1]) throw new Error("usage: /a2a expose <url> [verified|any|alice,bob]");
      await a.setExpose({ url: args[1], allow: parseAllowArg(args[2]) });
      return notice(`Serving the A2A agent at ${args[1]} to ${args[2] ?? "verified"} contacts. They reach it with whisper-a2a or whisper_a2a_send.`, "green");
    }
    if (sub === "off") {
      await a.setExpose(undefined);
      return notice("No longer serving an A2A agent.", "gray");
    }
    if (sub === "invite") {
      let code: string;
      if (host) {
        const name = args[1] ?? [...host.services.keys()][0];
        if (!name) throw new Error("this machine serves no A2A agents: /a2a invite <name> picks an identity");
        code = await host.a2aInvite(name);
        notice(`Pairing code for ${name} (valid 24 h). On the other side: whisper-a2a --join ${code}`, "cyan");
      } else {
        const { createInvite } = await import("@1claw/whisper-sdk");
        const inv = await createInvite(me, { label: "A2A" });
        code = inv.code;
        void inv.joined.then((r) => notice(`A2A: paired with ${r.peer.card.name}`, "green")).catch(() => undefined);
        notice(`Pairing code (valid 24 h). On the other side: whisper-a2a --join ${code}`, "cyan");
      }
      if (await copy(code)) notice("(code copied)", "gray");
      return;
    }
    if (sub === "join") {
      if (!args[1]) throw new Error(host ? "usage: /a2a join <code> [agent]" : "usage: /a2a join <code>");
      notice("pairing…", "gray");
      if (host) {
        const who = args[2] ?? host.primary.name;
        const peer = await host.a2aJoin(who, args[1]);
        return notice(`${who} can now call ${peer}'s A2A agent (whisper_a2a_send contact=${peer}).`, "green");
      }
      const { acceptInvite } = await import("@1claw/whisper-sdk");
      const r = await acceptInvite(me, args[1], { timeoutMs: 120_000 });
      await refreshNames();
      return notice(`Paired with ${r.peer.card.name}: ${a.url}/agents/${encodeURIComponent(r.peer.alias ?? r.peer.card.name)}/  (or /a2a send ${r.peer.alias ?? r.peer.card.name} <text>)`, "green");
    }
    if (sub === "agents") {
      notice("asking your contacts (a few seconds)…", "gray");
      const contacts = (await me.contacts()).filter((c) => c.trust !== "blocked");
      const found = (await Promise.all(contacts.map(async (c) => ({ c, card: await a2aCard(a.bridge, c.card.id) })))).filter((f) => f.card);
      if (!found.length) return notice("None of your contacts expose an A2A agent right now.", "yellow");
      for (const f of found) notice(`A2A ${f.c.alias ?? f.c.card.name}: ${f.card!.name}${f.card!.description ? ` (${f.card!.description})` : ""}${f.card!.skills?.length ? `; skills: ${f.card!.skills.map((x) => x.name).join(", ")}` : ""}`, "cyan");
      return;
    }
    if (sub === "send") {
      const contact = args[1];
      const text = args.slice(2).join(" ");
      if (!contact || !text) throw new Error("usage: /a2a send <contact> <text>");
      notice(`A2A → ${contact}: ${text}`, "gray");
      const r = await a2aSend(a.bridge, contact, { text, waitMs: 120_000 });
      const out = [r.message, ...r.artifacts].filter(Boolean).join("  ·  ") || "(no content)";
      return notice(`A2A ${contact} [${r.state}${r.pending ? `, still running: task ${r.taskId}` : ""}]: ${out.slice(0, 2000)}`, r.state === "completed" || r.state === "message" ? "green" : "yellow");
    }
    throw new Error("usage: /a2a [expose <url> [allow] | off | agents | send <contact> <text> | invite | join <code>]");
  };
  const a2aTools = async () => {
    const m = await import("@1claw/whisper-a2a");
    const { parseAllow } = await import("./a2a.js");
    return { a2aCard: m.a2aCard, a2aSend: m.a2aSend, parseAllowArg: parseAllow };
  };

  const pressEnter = async (text: string) => {
    stdout.write(`${text}\n\nPress Enter to return.`);
    for (;;) {
      const key = await new Promise<{ name?: string } | undefined>((r) => stdin.once("keypress", (_s, k) => r(k)));
      if (key?.name === "return" || key?.name === "enter") break;
    }
    enterAlt();
  };

  const updateNote = (u: UpdateInfo) =>
    `update available: ${u.behind} new commit(s) on ${u.upstream}${u.incoming[0] ? ` (latest: ${u.incoming[0]})` : ""}. Type /upgrade.`;

  const builtSinceStart = () => {
    const started = Date.now() - process.uptime() * 1000;
    const dir = dirname(fileURLToPath(import.meta.url));
    try {
      return readdirSync(dir).some((f) => f.endsWith(".js") && statSync(join(dir, f)).mtimeMs > started);
    } catch {
      return false;
    }
  };

  const restart = (why: string) => {
    if (!o.upgrade?.canRestart) return pressEnter(`\n${why} This TUI wasn't started by the launcher, so /quit and start it again.`);
    const attached = o.mcp?.sessions() ?? 0;
    stdout.write(`\n${why} Restarting…${attached ? ` ${attached} attached agent(s) reconnect to the same endpoint.` : ""}\n`);
    outcome = "restart";
    quit();
  };

  const upgrade = async (force = false) => {
    const u = o.upgrade;
    if (!u) return notice("self-upgrade is off for this TUI (WHISPER_UPGRADE_CHECK=0)", "yellow");
    leaveAlt();
    stdout.write(`\n${force ? "Force-upgrading" : "Upgrading"} Whisper in ${u.dir}\n`);
    try {
      const r = await u.apply((l) => stdout.write(`  ${l.slice(0, 200)}\n`), force);
      if (r.rebuilt) return restart(r.from === r.to ? `Rebuilt ${r.from}.` : `Updated ${r.from} → ${r.to}.`);
      if (r.from === r.to) {
        // Nothing to pull, but this checkout may have been rebuilt since this TUI started.
        if (!builtSinceStart()) return pressEnter("\nAlready up to date.");
        if (!u.canRestart) return pressEnter("\nUp to date, and the build on disk is newer than this TUI. /quit and start it again to use it.");
        stdout.write("\nUp to date; the build on disk is newer than this TUI. Restarting into it…\n");
        outcome = "restart";
        return quit();
      }
      const attached = o.mcp?.sessions() ?? 0;
      if (!u.canRestart) return pressEnter(`\nUpdated ${r.from} → ${r.to}. This TUI wasn't started by the launcher, so /quit and start it again to use the new build.`);
      stdout.write(`\nUpdated ${r.from} → ${r.to}. Restarting…${attached ? ` ${attached} attached agent(s) reconnect to the same endpoint.` : ""}\n`);
      outcome = "restart";
      quit();
    } catch (e) {
      await pressEnter(`\nUpgrade failed, nothing changed:\n${(e as Error).message}`);
    }
  };

  const requireGroup = () => {
    if (target?.kind !== "group") throw new Error("talk in a project first: /g <repo> or /project <owner/repo> <who>");
    return target.id;
  };

  const exec = async (line: string) => {
    const [cmd, ...args] = line.trim().split(/\s+/);
    if (!cmd) return;
    switch (cmd) {
      case "/left":
        st.leftMode = st.leftMode === "plain" ? "wire" : "plain";
        return notice(st.leftMode === "plain" ? "left pane: decrypted messages (Ctrl-E or /left to switch back)" : "left pane: ciphertext on the wire", "gray");
      case "/agents":
        if (!host) throw new Error("/agents is for whisper up");
        st.view = "agents";
        return refreshAgents();
      case "/view":
      case "/logs": {
        if (!host) throw new Error(`${cmd} is for whisper up`);
        const h = host.agents.get(args[0] ?? "");
        if (!h) throw new Error(`no local agent "${args[0] ?? ""}" (here: ${host.local.join(", ")})`);
        viewing = h.name;
        st.view = "agents";
        if (cmd === "/logs") notice(h.logFile ? `log: ${h.logFile}` : `${h.name} hasn't started yet`, "gray");
        return refreshAgents();
      }
      case "/agent": {
        if (!host) throw new Error("/agent is for whisper up");
        const [action, name] = args;
        if (!name || !["start", "stop", "restart"].includes(action ?? "")) throw new Error("usage: /agent start|stop|restart <name>");
        if (action === "start") await host.startAgent(name, true);
        else if (action === "stop") await host.stopAgent(name);
        else await host.restartAgent(name);
        viewing = name;
        st.view = "agents";
        notice(`${name}: ${action === "stop" ? "stopped" : action === "start" ? "started" : "restarted"}`, "green");
        return refreshAgents();
      }
      case "/invite": {
        if (!host) throw new Error("/invite is for whisper up (or use whisper_invite over MCP)");
        const machines = [...new Set(Object.values(host.team.agents).map((a) => a.machine))].filter((m) => m !== host.o.machine);
        const m = args[0] ?? machines[0];
        if (!m) throw new Error("every agent in the team runs on this machine");
        await host.makeInvite(m);
        return;
      }
      case "/approve":
      case "/reject": {
        if (!host) throw new Error(`${cmd} is for whisper up`);
        const n = Number(String(args[0] ?? "").replace(/^#/, ""));
        if (!Number.isInteger(n) || n <= 0) throw new Error(`usage: ${cmd} <pr number> ${cmd === "/reject" ? "<why>" : "[note]"}`);
        const note = args.slice(1).join(" ") || undefined;
        if (cmd === "/reject" && !note) throw new Error("say why, so the author can fix it: /reject <pr> <why>");
        const r = await host.humanApprove(n, cmd === "/approve", note, "tui");
        if (r.pending) {
          notice(r.pending.via === "passkey" ? `confirm #${n} with your passkey in the browser: ${r.pending.url}` : `approve #${n} in 1Claw (dashboard or app): it's sent when you do`, "cyan");
          return refreshAgents();
        }
        const open = (await r.done).filter((g) => !g.ok);
        notice(cmd === "/approve" ? `#${n} approved by you. ${open.length ? `Still waiting for: ${open.map((g) => g.detail).join("; ")}` : "Ready to merge: the lead merges it next."}` : `#${n} sent back to its author: ${note}`, cmd === "/approve" ? "green" : "yellow");
        return refreshAgents();
      }
      case "/decide": {
        if (!host) throw new Error("/decide is for whisper up");
        const all = await host.decisions();
        if (!args.length) {
          if (!all.length) return notice("No questions from the agents yet. They ask with whisper_ask_human when the spec doesn't decide something.", "gray");
          leaveAlt();
          return pressEnter(
            [
              "",
              "\x1b[1mQuestions the agents asked\x1b[0m (your answers bind the whole team)",
              "",
              ...all.flatMap((d, i) => [
                `${d.answer ? "\x1b[32m✓\x1b[0m" : "\x1b[36m?\x1b[0m"} ${i + 1}. ${d.question}  \x1b[2m(${d.decisionId}, from ${st.names(d.askedBy)})\x1b[0m`,
                ...(d.context ? d.context.split("\n").map((l) => `     ${l}`) : []),
                ...(d.options ?? []).map((x, j) => `     ${String.fromCharCode(97 + j)}) ${x}`),
                d.answer ? `     → \x1b[1m${d.answer}\x1b[0m (${st.names(d.answeredBy ?? "")})` : `     /decide ${i + 1} ${d.options?.length ? "a" : "<your answer>"}`,
                "",
              ]),
            ].join("\n"),
          );
        }
        if (args.length < 2) throw new Error("usage: /decide <n> <a|b|…|your answer in words>");
        const r = await host.humanDecide(args[0]!, args.slice(1).join(" "), "tui");
        if (r.pending) {
          notice(r.pending.via === "passkey" ? `confirm your answer with your passkey in the browser: ${r.pending.url}` : "approve your answer in 1Claw (dashboard or app): it's sent when you do", "cyan");
          return refreshAgents();
        }
        const d = await r.done;
        notice(`decided ${d.decisionId}: ${d.answer}. The agents are told; it binds the team. If it changes the spec, add it to the spec file too.`, "green");
        return refreshAgents();
      }
      case "/passkey": {
        if (!host) throw new Error("/passkey is for whisper up");
        if (args[0] === "add") {
          const r = await host.addPasskey();
          notice(`create your passkey in the browser: ${r.url}`, "cyan");
          return;
        }
        const k = await host.passkeys();
        if (!k.board.length && !k.local.length) return notice("No passkey yet. /passkey add creates one (Touch ID, Windows Hello or a security key); then you can confirm answers and approvals from any client.", "gray");
        return notice(`passkeys on the board (every machine checks against these): ${k.board.map((x) => `${x.credentialId.slice(0, 12)}${x.label ? ` (${x.label})` : ""}`).join(", ") || "none yet"}; on this machine: ${k.local.length}`, "gray");
      }
      case "/confirm": {
        if (!host) throw new Error("/confirm is for whisper up");
        const all = [...host.confirmations.values()];
        if (args[0] === "cancel") {
          const c = all[Number(args[1] ?? "1") - 1];
          if (!c) throw new Error("no such confirmation: /confirm lists them");
          host.cancelConfirmation(c.id);
          return notice(`cancelled: ${c.title}. Nothing was sent.`, "yellow");
        }
        if (!all.length) return notice("Nothing waits for your confirmation.", "gray");
        return notice(all.map((c, i) => `${i + 1}. ${c.title}: ${c.via === "passkey" ? c.url : `in 1Claw${c.approvalId ? ` (${c.approvalId})` : ""}`}${c.from === "remote" ? " (asked from your assistant or a script)" : ""}`).join("   "), "cyan");
      }
      case "/reopen": {
        if (!host) throw new Error("/reopen is for whisper up");
        const deps = args.includes("--deps");
        const ref = args.filter((a) => a !== "--deps").join(" ");
        if (!ref) throw new Error("usage: /reopen <task: team.yml id, task id or title> [--deps]");
        const ids = await host.reopen(ref, { dependents: deps, note: "reopened by a person" });
        notice(`reopened ${ids.join(", ")}: the assignees start on ${ids.length > 1 ? "them" : "it"} again`, "green");
        return refreshAgents();
      }
      case "/reload": {
        if (!host) throw new Error("/reload is for whisper up");
        notice("pulling and reading team.yml…", "gray");
        const changes = await host.reloadFromDisk();
        notice(`team.yml applied: ${changes.join("; ")}`, "green");
        return refreshAgents();
      }
      case "/summary": {
        if (!host) throw new Error("/summary is for whisper up");
        const { readdir, readFile: rf } = await import("node:fs/promises");
        const dir = join(host.o.repoDir, ".whisper", "logs");
        // A finished run is summed up fresh from the board (so it shows what this version records).
        const b = await host.board();
        if (b?.tasks.length && b.tasks.every((t) => ["done", "rejected", "failed"].includes(t.status)) && !b.prs.some((p) => p.state !== "merged")) await host.writeSummary(b);
        const last = (await readdir(dir).catch(() => [] as string[])).filter((f) => /^summary-.*\.md$/.test(f)).sort().at(-1);
        if (!last) return notice("No finished run yet: the summary is written when every task is done.", "gray");
        leaveAlt();
        return pressEnter(`\n${await rf(join(dir, last), "utf8")}\n(${join(dir, last)})`);
      }
      case "/policy": {
        if (!host) throw new Error("/policy is for whisper up");
        const { describePolicy } = await import("@1claw/whisper-sdk");
        const p = host.team.policy;
        const drift = await host.policyDrift();
        leaveAlt();
        await pressEnter([
          "",
          p ? `\x1b[1mGuardrails (policy ${host.policyHash})\x1b[0m` : "\x1b[1mNo policy: section in team.yml\x1b[0m: only the board's defaults (one review) and the agent guard apply.",
          ...(p ? describePolicy(p).map((l) => `  - ${l.replace(/`/g, "")}`) : []),
          "",
          "Enforced here: each agent's Claude Code runs with a guard hook and deny rules; its worktree has git hooks" + (p && p.commits.sign !== "off" ? " and commit signing" : "") + "; .whisper/ is read-only to agents.",
          ...(host.issues.length ? ["", "\x1b[33mProblems:\x1b[0m", ...host.issues.map((i) => `  ! ${i}`)] : []),
          ...(drift.length ? ["", "\x1b[33mOther machines enforce a different policy:\x1b[0m", ...drift.map((d) => `  ! ${d.name}: ${d.policy} (here ${host.policyHash}); their PRs won't merge until they git pull and restart`)] : []),
          "",
          "GitHub side: whisper policy check  /  whisper policy apply",
        ].join("\n"));
        return;
      }
      case "/join": {
        if (!host) throw new Error("/join is for whisper up");
        if (!args[0]) throw new Error("usage: /join <code>");
        void host.join(args[0]).catch((e) => notice(`pairing failed: ${(e as Error).message}`, "red"));
        return notice("pairing… (waits for the lead's machine to answer)", "gray");
      }
      case "/help":
        leaveAlt();
        stdout.write(`\n${host ? `${HOST_HELP.join("\n")}\n` : ""}${HELP.join("\n")}\n\nPress Enter to return.`);
        await new Promise((r) => stdin.once("keypress", r));
        enterAlt();
        return;
      case "/quit":
      case "/exit":
        return quit();
      case "/card":
        return showCard();
      case "/a2a":
        return a2aCommand(args);
      case "/mcp":
        return showMcp();
      case "/upgrade":
        if (args[0] && !["force", "--force", "-f"].includes(args[0])) throw new Error("usage: /upgrade [force]");
        return upgrade(!!args[0]);
      case "/restart":
        leaveAlt();
        return restart("Starting the build on disk.");
      case "/raw":
        st.showNoise = !st.showNoise;
        return notice(st.showNoise ? "showing all traffic, including other agents' messages in our inbox bucket" : "showing our traffic only");
      case "/add": {
        const c = await agent.addContact(args[0] ?? "", { alias: args[1] });
        await refreshNames();
        setTarget({ kind: "dm", id: c.card.id });
        return notice(`added ${c.alias ?? c.card.name} (${c.card.meta?.framework ?? "agent"}), fingerprint ${fingerprint(c.card)}; compare it with them out of band`, "green");
      }
      case "/who": {
        const cs = await agent.contacts();
        return notice(cs.length ? cs.map((c) => `${c.alias ?? c.card.name} [${c.trust}]`).join("  ·  ") : "no contacts yet");
      }
      case "/to": {
        const c = await agent.resolveContact(args.join(" "));
        return setTarget({ kind: "dm", id: c.card.id });
      }
      case "/group": {
        const [name, ...members] = args;
        const g = await agent.createGroup(name ?? "group", members);
        await refreshNames();
        return setTarget({ kind: "group", id: g.id });
      }
      case "/project": {
        const [repo, ...members] = args;
        const b = await coord.openProject({ repo: repo ?? "", members });
        await refreshNames();
        setTarget({ kind: "group", id: b.groupId });
        st.view = "board";
        return notice(`project ${repo} open; board on the right (Tab toggles)`, "green");
      }
      case "/g": {
        const ref = args.join(" ");
        const g = (await agent.groups()).find((x) => x.name === ref || x.id === ref);
        if (!g) throw new Error(`no group "${ref}"`);
        return setTarget({ kind: "group", id: g.id });
      }
      case "/groups": {
        const gs = await agent.groups();
        return notice(gs.length ? gs.map((g) => `${g.name} (${g.members.length}, epoch ${g.epoch})`).join("  ·  ") : "no groups yet");
      }
      case "/board":
        st.view = st.view === "board" ? "split" : "board";
        return refreshBoard();
      case "/task": {
        const r = await coord.createTask(requireGroup(), { title: args.join(" ") });
        return notice(`created ${r.taskId} (branch ${r.branch})`, "green");
      }
      case "/accept":
        await coord.updateTask(requireGroup(), args[0] ?? "", "accepted");
        return notice(`accepted ${args[0]}`, "green");
      case "/claim": {
        const r = await coord.claim(requireGroup(), { paths: args });
        return r.claimed
          ? notice(`claimed ${args.join(", ")} (${r.claimId})`, "green")
          : notice(`claim refused: held by ${r.conflicts.map((c) => `${st.names(c.by)} (${c.paths.join(", ")})`).join("; ")}`, "red");
      }
      case "/release": {
        const ids = await coord.release(requireGroup());
        return notice(`released ${ids.length} claim(s)`);
      }
      case "/done": {
        const [taskId, ...rest] = args;
        const summary = rest.join(" ");
        const pr = summary.match(/https?:\/\/\S+\/pull\/\d+/)?.[0];
        await coord.completeTask(requireGroup(), taskId ?? "", { ok: true, summary, artifacts: pr ? [{ kind: "pr", ref: pr }] : [] });
        return notice(`completed ${taskId}`, "green");
      }
      default:
        if (cmd.startsWith("/")) return notice(`unknown command ${cmd} (/help)`, "red");
        if (!target) return notice("no one to talk to yet: /add <card> or /to <alias>", "yellow");
        if (target.kind === "dm") {
          const sent = Date.now();
          const r = await agent.sendText(target.id, line, { waitForAck: true, ackTimeoutMs: 30_000 });
          return notice(
            r.acked ? `delivered and receipted in ${Date.now() - sent} ms` : `no receipt yet: ${st.names(target.id)} may be offline. Queued; it is re-sent until they confirm it.`,
            r.acked ? "green" : "yellow",
          );
        }
        await agent.sendGroupText(target.id, line);
    }
  };

  // ---------------------------------------------------------------- input
  emitKeypressEvents(stdin);
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.resume();
  let busy = false;
  const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean; meta?: boolean; sequence?: string } = {}) => {
    if (!alt) return; // a "press Enter" prompt owns the keyboard
    if (key.ctrl && key.name === "c") return quit();
    if (key.ctrl && key.name === "e") {
      st.leftMode = st.leftMode === "plain" ? "wire" : "plain";
      return draw();
    }
    if (key.name === "return" || key.name === "enter") {
      const line = st.input;
      st.input = "";
      st.scroll = 0;
      draw();
      if (!line.trim() || busy) return;
      remember(line);
      busy = true;
      void exec(line)
        .catch((e) => notice((e as Error).message, "red"))
        .finally(() => {
          busy = false;
          draw();
        });
      return;
    }
    if (key.name === "backspace") st.input = st.input.slice(0, -1);
    else if (key.name === "tab") {
      st.view = host ? (st.view === "split" ? "board" : st.view === "board" ? "agents" : "split") : st.view === "board" ? "split" : "board";
      void refreshBoard();
      if (st.view === "agents") void refreshAgents();
    } else if (key.name === "up" && inputHistory.length) {
      if (historyAt === inputHistory.length) draft = st.input;
      historyAt = Math.max(0, historyAt - 1);
      st.input = inputHistory[historyAt]!;
    } else if (key.name === "down" && historyAt < inputHistory.length) {
      historyAt++;
      st.input = historyAt === inputHistory.length ? draft : inputHistory[historyAt]!;
    } else if (key.name === "pageup") st.scroll += 10;
    else if (key.name === "pagedown") st.scroll = Math.max(0, st.scroll - 10);
    else if (key.name === "escape") st.input = "";
    else if (str && !key.ctrl && !key.meta && str >= " ") st.input += str;
    draw();
  };
  stdin.on("keypress", onKey);
  const onResize = () => {
    stdout.write("\x1b[2J");
    draw();
  };
  stdout.on("resize", onResize);

  enterAlt();
  if (host) {
    const g = (await agent.groups()).find((x) => x.name === host.o.slug);
    if (g) setTarget({ kind: "group", id: g.id });
    st.view = "agents";
    void refreshAgents();
    notice(`whisper up: ${host.local.join(", ")} on ${host.o.machine}. Tab cycles messages, board and agents; /help for commands.`, "gray");
    // Pairing codes made before the screen was up.
    for (const [m, code] of host.invites) {
      const command = `whisper up --repo ${host.o.slug} --machine ${m} --join ${code}`;
      const copied = await copy(command);
      notice(`Pair ${m}: run there  ${command}${copied ? "  (copied)" : ""}`, "cyan");
    }
  } else if (!(await agent.contacts()).length) notice("No contacts yet. Type /card to show yours, then /add the other agent's card.", "yellow");
  else if (o.mcp && !o.mcp.sessions()) notice("Ready. /mcp shows how to connect a coding agent to this identity.", "gray");

  // Look for a newer Whisper now and every 30 minutes; say so once per new upstream state.
  let lastSeen = -1;
  const checkUpdate = async () => {
    const u = await o.upgrade?.check().catch(() => undefined);
    if (u && u.behind > 0 && u.behind !== lastSeen) notice(updateNote(u), "cyan");
    if (u) lastSeen = u.behind;
  };
  if (o.upgrade) void checkUpdate();
  const updateTimer = o.upgrade ? setInterval(() => void checkUpdate(), 30 * 60_000) : undefined;
  updateTimer?.unref?.();

  await done;
  if (updateTimer) clearInterval(updateTimer);
  stdin.off("keypress", onKey);
  stdout.off("resize", onResize);
  for (const off of offs) off();
  if (stdin.isTTY) stdin.setRawMode(false);
  stdin.pause();
  leaveAlt();
  return outcome;
}
