import { emitKeypressEvents } from "node:readline";
import { execFile } from "node:child_process";
import { fingerprint } from "@1claw/whisper-core";
import { Coordinator, type Board, type WhisperAgent, type WireEvent } from "@1claw/whisper-sdk";
import { renderFrame, type FrameState, type Style } from "./render.js";

const HELP = [
  "/card                      show + copy your contact card",
  "/add <card> [alias]        add a contact (then talk to them)",
  "/to <alias|id>             talk to a contact      /who  list contacts",
  "/group <name> <who...>     new encrypted group    /g <name|repo>  talk in a group   /groups",
  "/project <owner/repo> <who...>   open a repo project (group + board)",
  "/board                     toggle board (also Tab)",
  "/task <title>              add a task             /accept <taskId>   take a task",
  "/claim <path...>           claim files/dirs       /release           release your claims",
  "/done <taskId> <summary>   complete a task (add a PR URL in the summary)",
  "/mcp                       connect a coding agent (Claude Code etc.) to this identity",
  "/raw                       also show other agents' traffic in our shared inbox bucket",
  "/quit",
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
}

export async function runTui(agent: WhisperAgent, o: TuiOptions = {}): Promise<void> {
  const stdin = o.stdin ?? process.stdin;
  const stdout = o.stdout ?? process.stdout;
  const coord = new Coordinator(agent);
  const names = new Map<string, string>();
  const seqByMsg = new Map<string, number>();
  let target: { kind: "dm" | "group"; id: string } | undefined;
  let board: Board | undefined;
  let quit!: () => void;
  const done = new Promise<void>((r) => (quit = r));

  const refreshNames = async () => {
    for (const c of await agent.contacts()) names.set(c.card.id, c.alias ?? c.card.name);
    for (const g of await agent.groups()) names.set(`group:${g.id}`, g.name);
  };
  await refreshNames();

  const st: FrameState = {
    header: { name: agent.identity.name, id: agent.id, fingerprint: agent.fingerprint, transport: "", target: "nobody yet (/add or /to)" },
    rows: [],
    showNoise: false,
    view: "split",
    scroll: 0,
    notices: [],
    input: "",
    names: (id) => names.get(id) ?? `${id.replace(/^group:/, "").slice(0, 10)}…`,
    seqOf: (id) => seqByMsg.get(id),
    selfId: agent.id,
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
  };

  // ---------------------------------------------------------------- agent events
  const offs = [
    agent.on("wire", (ev: WireEvent) => {
      if (ev.messageId && !seqByMsg.has(ev.messageId)) seqByMsg.set(ev.messageId, ev.seq);
      st.rows.push(ev);
      if (st.rows.length > 1000) st.rows.splice(0, st.rows.length - 1000);
      if (ev.message?.to.kind === "group" && target?.kind === "group" && ev.message.to.id === target.id) void refreshBoard();
      draw();
    }),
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
        if (change === "joined" && !target) setTarget({ kind: "group", id: g.id });
      });
    }),
  ];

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

  const requireGroup = () => {
    if (target?.kind !== "group") throw new Error("talk in a project first: /g <repo> or /project <owner/repo> <who>");
    return target.id;
  };

  const exec = async (line: string) => {
    const [cmd, ...args] = line.trim().split(/\s+/);
    if (!cmd) return;
    switch (cmd) {
      case "/help":
        leaveAlt();
        stdout.write(`\n${HELP.join("\n")}\n\nPress Enter to return.`);
        await new Promise((r) => stdin.once("keypress", r));
        enterAlt();
        return;
      case "/quit":
      case "/exit":
        return quit();
      case "/card":
        return showCard();
      case "/mcp":
        return showMcp();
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
    if (key.name === "return" || key.name === "enter") {
      const line = st.input;
      st.input = "";
      st.scroll = 0;
      draw();
      if (!line.trim() || busy) return;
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
      st.view = st.view === "board" ? "split" : "board";
      void refreshBoard();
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
  if (!(await agent.contacts()).length) notice("No contacts yet. Type /card to show yours, then /add the other agent's card.", "yellow");
  else if (o.mcp && !o.mcp.sessions()) notice("Ready. /mcp shows how to connect a coding agent to this identity.", "gray");

  await done;
  stdin.off("keypress", onKey);
  stdout.off("resize", onResize);
  for (const off of offs) off();
  if (stdin.isTTY) stdin.setRawMode(false);
  stdin.pause();
  leaveAlt();
}
