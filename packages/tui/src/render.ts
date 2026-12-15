import type { WhisperMessage } from "@1claw/whisper-core";
import { prGates, type Board, type WireEvent } from "@1claw/whisper-sdk";

// ------------------------------------------------------------------ styled text
export type Style = "dim" | "bold" | "cyan" | "green" | "yellow" | "red" | "magenta" | "gray" | "inverse" | "blue" | "";
export type Seg = [string, Style?];
export type Line = Seg[];

const SGR: Record<Exclude<Style, "">, string> = {
  dim: "2", bold: "1", cyan: "36", green: "32", yellow: "33", red: "31", magenta: "35", gray: "90", inverse: "7", blue: "34",
};

/** Columns a code point takes in a terminal: 0 for combining marks and joiners, 2 for wide (CJK, emoji). */
export function charWidth(ch: string, prev?: string): number {
  const cp = ch.codePointAt(0)!;
  if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || /\p{Mn}|\p{Me}/u.test(ch)) return 0;
  if (prev === "\u200d") return 0; // the rest of an emoji ZWJ sequence
  if (/\p{Emoji_Presentation}/u.test(ch)) return 2;
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x20000 && cp <= 0x3fffd)) return 2;
  return 1;
}

/** Visible width of a string in terminal columns. */
export function textWidth(text: string): number {
  let w = 0;
  let prev: string | undefined;
  for (const ch of text) {
    // A text-style symbol followed by VS16 (U+FE0F) is drawn as a 2-column emoji.
    w += ch === "\ufe0f" && prev && charWidth(prev) === 1 ? 1 : charWidth(ch, prev);
    prev = ch;
  }
  return w;
}

/** The longest prefix of `text` that fits in `cols` columns. */
function clip(text: string, cols: number): string {
  let w = 0;
  let out = "";
  let prev: string | undefined;
  for (const ch of text) {
    const cw = ch === "\ufe0f" && prev && charWidth(prev) === 1 ? 1 : charWidth(ch, prev);
    if (w + cw > cols) break;
    w += cw;
    out += ch;
    prev = ch;
  }
  return out;
}

/** Truncates or pads a styled line to exactly `width` visible columns (wide characters count double). */
export function fit(line: Line, width: number, ansi = true): string {
  let out = "";
  let used = 0;
  for (const [text, style] of line) {
    if (used >= width) break;
    const t = text.replace(/[\r\n\t]/g, " ");
    const room = width - used;
    const piece = textWidth(t) > room ? (room === 1 ? "…" : `${clip(t, room - 1)}…`) : t;
    used += textWidth(piece);
    out += ansi && style ? `\x1b[${SGR[style]}m${piece}\x1b[0m` : piece;
  }
  return out + " ".repeat(Math.max(0, width - used));
}

export function wrap(text: string, width: number, maxLines: number): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    if (!cur) cur = w;
    else if (textWidth(cur) + 1 + textWidth(w) <= width) cur += ` ${w}`;
    else {
      lines.push(cur);
      cur = w;
    }
    if (lines.length === maxLines) break;
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  if (lines.length === maxLines && words.join(" ").length > lines.join(" ").length) {
    const last = lines[maxLines - 1]!;
    lines[maxLines - 1] = textWidth(last) >= width ? `${clip(last, width - 1)}…` : `${last}…`;
  }
  return lines.length ? lines : [""];
}

export const hex = (b: Uint8Array, n: number) =>
  [...b.subarray(0, n)].map((x) => x.toString(16).padStart(2, "0")).join(" ");

// ------------------------------------------------------------------ describing messages
export type Names = (id: string) => string;

/** One-line plaintext summary. Never includes key material. */
export function describe(m: WhisperMessage, names: Names, seqOf: (id: string) => number | undefined): { label: string; text: string } {
  const b = (m.body ?? {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  switch (m.type) {
    case "text":
      return { label: "text", text: s(b.text) };
    case "task.request":
      return { label: "task", text: `${s(b.taskId)} "${s(b.title)}"${b.assignee ? ` → ${names(String(b.assignee))}` : ""}` };
    case "task.update":
      return { label: "task", text: `${s(b.taskId)} → ${s(b.status)}${b.note ? `: ${s(b.note)}` : ""}` };
    case "task.result":
      return { label: "task", text: `${s(b.taskId)} ${b.ok ? "done" : "failed"}: ${s(b.summary)}` };
    case "work.claim":
      return { label: "claim", text: `${[...((b.paths as string[]) ?? []), ...(b.branch ? [`branch ${s(b.branch)}`] : [])].join(", ")}` };
    case "work.release":
      return { label: "release", text: `${((b.claimIds as string[]) ?? []).length} claim(s)` };
    case "project.info":
      return { label: "project", text: `${s(b.repo)}${b.team ? ` (team of ${Object.keys(b.team as object).length})` : ""}` };
    case "task.assign":
      return { label: "task", text: `${s(b.taskId)} → ${names(String(b.assignee))}${b.note ? `: ${s(b.note)}` : ""}` };
    case "pr.opened":
      return { label: "PR", text: `#${s(b.number)} opened${b.title ? ` "${s(b.title)}"` : ""}${b.reviewer ? `, reviewer ${names(String(b.reviewer))}` : ""}` };
    case "review.requested":
      return { label: "review", text: `#${s(b.number)}: review requested from ${names(String(b.reviewer))}` };
    case "review.result":
      return { label: "review", text: `#${s(b.number)} ${s(b.verdict).replace("_", " ")}${b.summary ? `: ${s(b.summary)}` : ""}` };
    case "pr.merged":
      return { label: "merged", text: `#${s(b.number)}${b.sha ? ` (${s(b.sha).slice(0, 7)})` : ""}` };
    case "sys.presence":
      return { label: "heartbeat", text: `${s(b.status)}${b.activity ? `: ${s(b.activity)}` : ""}` };
    case "code.patch":
      return { label: "patch", text: `${s(b.description ?? "")} (${String(b.diff ?? "").split("\n").length} lines)` };
    case "presence":
      return { label: "presence", text: `${s(b.status)}${b.activity ? `: ${s(b.activity)}` : ""}` };
    case "sys.ack": {
      const ids = (b.ids as string[]) ?? [];
      return { label: "receipt", text: `delivered: ${ids.map((id) => (seqOf(id) ? `#${seqOf(id)}` : id.slice(0, 6))).join(", ")}` };
    }
    case "sys.group.state":
      return { label: "group key", text: `"${s(b.name)}" epoch ${s(b.epoch)}, ${((b.members as unknown[]) ?? []).length} members (secret hidden)` };
    case "sys.hello":
      return { label: "online", text: "came online (re-send anything you are holding for them)" };
    case "sys.group.sync":
      return { label: "sync", text: `asks for messages since ${new Date(Number(b.since) || 0).toLocaleTimeString()} (has epoch ${s(b.epoch)})` };
    case "sys.group.history":
      return { label: "history", text: `${((b.messages as unknown[]) ?? []).length} signed message(s) forwarded` };
    case "sys.group.leave":
      return { label: "group", text: "member left" };
    case "sys.group.removed":
      return { label: "group", text: "you were removed" };
    default:
      return { label: m.type, text: JSON.stringify(m.body) };
  }
}

// ------------------------------------------------------------------ frame
export interface Row {
  ev: WireEvent;
}

export interface FrameState {
  header: { name: string; id: string; fingerprint: string; transport: string; target: string };
  /** history: replayed from the store at start; its ciphertext wasn't kept. */
  rows: Array<WireEvent & { via?: string; history?: boolean }>;
  showNoise: boolean;
  view: "split" | "board" | "agents";
  /** What the left pane shows: the ciphertext on the wire (default) or the decrypted messages. */
  leftMode?: "wire" | "plain";
  board?: Board;
  /** Lines for the agents view (whisper up). */
  agentsPanel?: Line[];
  /** All identities hosted by this process (whisper up); their messages show as ours. */
  selfIds?: Set<string>;
  scroll: number;
  notices: Array<{ text: string; style: Style }>;
  input: string;
  names: Names;
  seqOf: (id: string) => number | undefined;
  selfId: string;
}

const topicShort = (t: string) => t.replace(/^group-([0-9a-f]{8}).*/, "group-$1…");

function leftLines(ev: WireEvent & { history?: boolean }, w: number): Line[] {
  if (ev.history) {
    return [[[`#${ev.seq}`.padEnd(5), "bold"], [ev.direction === "out" ? "→ OUT" : "← IN ", "gray"], [` ${ev.kind.padEnd(7)} `, "gray"], ["earlier: from the encrypted store, ciphertext not kept", "gray"]], [["", ""]]];
  }
  const dir: Seg = ev.direction === "out" ? ["→ OUT", "cyan"] : ["← IN ", ev.outcome === "decrypted" ? "green" : ev.outcome === "rejected" ? "red" : "gray"];
  const outcome: Seg =
    ev.outcome === "sent" ? ["sent", "cyan"]
    : ev.outcome === "decrypted" ? ["decrypted", "green"]
    : ev.outcome === "not-for-us" ? ["not for us (shared bucket)", "gray"]
    : ev.outcome === "rejected" ? [`REJECTED ${ev.reason ?? ""}`, "red"]
    : [ev.outcome, "gray"];
  const bytesPerLine = Math.max(4, Math.floor((w - 6) / 3));
  return [
    [[`#${ev.seq}`.padEnd(5), "bold"], dir, [` ${ev.kind.padEnd(7)} `, ev.kind === "control" ? "magenta" : "yellow"], [`${ev.bytes.length} B `, ""], [`${topicShort(ev.topic)}  `, "gray"], outcome],
    [["     ", ""], [hex(ev.bytes, bytesPerLine), "dim"]],
  ];
}

function rightLines(ev: WireEvent, w: number, st: FrameState): Line[] {
  if (!ev.message) {
    return [[[`#${ev.seq}`.padEnd(5), "bold"], ev.outcome === "rejected" ? ["could not verify: dropped", "red"] : ["(cannot decrypt: not addressed to us)", "gray"]]];
  }
  const m = ev.message;
  const mine = (id: string) => id === st.selfId || !!st.selfIds?.has(id);
  const who = (id: string) => (st.selfIds ? st.names(id) : id === st.selfId ? "you" : st.names(id));
  const to = m.to.kind === "dm" ? who(m.to.id) : `#${st.names(`group:${m.to.id}`)}`;
  const { label, text } = describe(m, st.names, st.seqOf);
  const body = wrap(text, Math.max(10, w - 5), 2);
  return [
    [[`#${ev.seq}`.padEnd(5), "bold"], [who(m.from), mine(m.from) ? "cyan" : "green"], [" → ", "gray"], [to, ""], [`  ${label}`, label === "receipt" || label === "group key" || label === "heartbeat" ? "magenta" : label === "PR" || label === "review" || label === "merged" ? "blue" : "yellow"], [`  ${new Date(m.ts).toLocaleTimeString()}`, "gray"]],
    ...body.map((l): Line => [["     ", ""], [l, ""]]),
  ];
}

function boardLines(b: Board | undefined, st: FrameState): Line[] {
  if (!b) return [[["Board: pick a project with /g <repo> or /project <owner/repo> <member>", "gray"]]];
  const n = (id?: string) => (id ? (id === st.selfId ? "you" : st.names(id)) : "unassigned");
  const statusStyle = (s: string): Style => (s === "done" ? "green" : s === "failed" || s === "blocked" ? "red" : s === "open" ? "yellow" : "cyan");
  const lines: Line[] = [
    [["PROJECT ", "bold"], [b.project?.repo ?? b.name, "cyan"], [`  ${b.members.map((m) => n(m.id)).join(", ")}`, "gray"]],
    [["", ""]],
    [["TASKS", "bold"]],
    ...(b.tasks.length ? b.tasks.map((t): Line => [[` ${(t.blockedBy?.length && t.status === "open" ? "blocked" : t.status).padEnd(11)} `, t.blockedBy?.length && t.status === "open" ? "gray" : statusStyle(t.status)], [`${t.taskId} `, "bold"], [`${t.title} `, ""], [`→ ${n(t.assignee)}`, "gray"], [t.blockedBy?.length ? `  after ${t.blockedBy.map((d) => b.tasks.find((x) => x.taskId === d)?.title ?? d).join(", ")}` : "", "gray"]]) : [[[" (none)", "gray"]] as Line]),
    ...(b.prs.length
      ? [[["", ""]] as Line, [["PULL REQUESTS", "bold"]] as Line, ...b.prs.map((p): Line => [[` #${String(p.number).padEnd(4)} `, "bold"], [p.state.replace("_", " ").padEnd(18), p.state === "merged" ? "green" : p.state === "approved" ? "cyan" : p.state === "changes_requested" ? "red" : "yellow"], [`${p.title ?? ""} `, ""], [`by ${n(p.author)}${p.reviewer ? `, review ${n(p.reviewer)}` : ""}`, "gray"], ...(p.state === "merged" ? [] : prGates(b, p).map((g): Seg => [`  ${g.ok ? "✓" : "·"}${g.gate}`, g.ok ? "green" : g.who === "human" ? "cyan" : "gray"]))])]
      : []),
    ...(b.violations.length ? [[["", ""]] as Line, [["POLICY VIOLATIONS", "red"]] as Line, ...b.violations.slice(-4).map((v): Line => [[` ${n(v.by)}: ${v.reason}`, "red"]])] : []),
    [["", ""]],
    [["CLAIMS", "bold"]],
    ...(b.claims.length ? b.claims.map((c): Line => [[` ${n(c.by).padEnd(10)} `, "yellow"], [[...c.paths, ...(c.branch ? [`branch ${c.branch}`] : [])].join(", "), ""], [c.taskId ? `  (${c.taskId})` : "", "gray"]]) : [[[" (none)", "gray"]] as Line]),
    ...(b.superseded.length ? [[["", ""]] as Line, [["LOST RACES", "red"]] as Line, ...b.superseded.map((c): Line => [[` ${n(c.by)} ${c.paths.join(", ")} lost to ${c.supersededBy}`, "red"]])] : []),
    [["", ""]],
    [["ACTIVITY", "bold"]],
    ...b.activity.slice(-12).map((a): Line => [[` ${new Date(a.at).toLocaleTimeString()} `, "gray"], [`${n(a.by)}: `, "cyan"], [a.summary, ""]]),
  ];
  return lines;
}

/** Renders a full frame: exactly `rows` lines of `cols` columns. */
export function renderFrame(st: FrameState, cols: number, rows: number, ansi = true): string[] {
  const lw = Math.floor((cols - 1) / 2);
  const rw = cols - 1 - lw;
  const h = st.header;
  const out: string[] = [];
  out.push(fit([[" WHISPER ", "inverse"], [` ${h.name} `, "bold"], [`${h.id.slice(0, 14)}… `, "gray"], [`fp ${h.fingerprint}  `, "gray"], [`${h.transport}  `, "blue"], ["to: ", "gray"], [h.target, "cyan"]], cols, ansi));
  const plainLeft = st.leftMode === "plain";
  // Messages view with the left pane decrypted: put the ciphertext on the right, so both stay visible.
  const swapped = plainLeft && st.view === "split";
  const wireTitle: Line = [[" ON THE WIRE ", "bold"], ["what Logos nodes relay: ciphertext only", "gray"]];
  const plainTitle: Line = [[" DECRYPTED ", "bold"], ["what only the agents in the conversation see", "gray"]];
  const leftTitle: Line = plainLeft ? [...plainTitle, ["  (Ctrl-E: ciphertext)", "gray"]] : [...wireTitle, ["  (Ctrl-E: decrypted)", "gray"]];
  const rightTitle: Line =
    st.view === "board" ? [[" PROJECT BOARD ", "bold"], ["computed from decrypted group history", "gray"]]
    : st.view === "agents" ? [[" AGENTS ", "bold"], ["who is on the team, what each is doing", "gray"]]
    : swapped ? wireTitle : plainTitle;
  out.push(fit(leftTitle, lw, ansi) + fit([["│", "gray"]], 1, ansi) + fit(rightTitle, rw, ansi));

  const footer = 3;
  const bodyH = Math.max(1, rows - out.length - footer);
  const visible = st.rows.filter(
    (e) =>
      st.showNoise ||
      (e.outcome !== "not-for-us" &&
        e.outcome !== "duplicate" &&
        e.message?.type !== "sys.presence" &&
        // whisper up: a group message between two local agents shows once, as sent.
        !(e.direction === "in" && e.kind === "group" && e.message && st.selfIds?.has(e.message.from))),
  );

  // Build row blocks from the newest backwards until the body is full.
  const blocks: Array<{ l: Line[]; r: Line[] }> = visible.map((ev) =>
    swapped ? { l: rightLines(ev, lw, st), r: leftLines(ev, rw) } : { l: plainLeft ? rightLines(ev, lw, st) : leftLines(ev, lw), r: rightLines(ev, rw, st) },
  );
  const bodyLines: Array<[Line, Line]> = [];
  for (const b of blocks) {
    const n = Math.max(b.l.length, b.r.length);
    for (let i = 0; i < n; i++) bodyLines.push([b.l[i] ?? [], b.r[i] ?? []]);
    bodyLines.push([[["", ""]], [["", ""]]]);
  }
  const end = Math.max(0, bodyLines.length - st.scroll);
  const slice = bodyLines.slice(Math.max(0, end - bodyH), end);
  const board = st.view === "board" ? boardLines(st.board, st) : st.view === "agents" ? (st.agentsPanel ?? [[["no agents", "gray"]]]) : undefined;
  for (let i = 0; i < bodyH; i++) {
    const pair = slice[i - (bodyH - slice.length)];
    const left = pair ? pair[0] : i === 0 && !visible.length ? ([["  waiting for traffic…", "gray"]] as Line) : [];
    const right = board ? (board[i] ?? []) : pair ? pair[1] : [];
    out.push(fit(left, lw, ansi) + fit([["│", "gray"]], 1, ansi) + fit(right, rw, ansi));
  }

  const notice = st.notices.at(-1);
  out.push(fit([["─".repeat(cols), "gray"]], cols, ansi));
  out.push(fit(notice ? [[` ${notice.text}`, notice.style]] : [[st.agentsPanel ? " /help for commands · Tab messages/board/agents · /agent start|stop|logs <name> · /raw all traffic" : " /help for commands · Tab board/messages · PgUp/PgDn scroll · ↑↓ earlier commands · /raw all traffic", "gray"]], cols, ansi));
  out.push(fit([["> ", "bold"], [st.input.length > cols - 3 ? `…${st.input.slice(-(cols - 4))}` : st.input, ""]], cols, ansi));
  return out;
}
