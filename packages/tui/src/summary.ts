import type { A2ACall } from "@1claw/whisper-a2a";
import type { Board, Confirmation } from "@1claw/whisper-sdk";

/** Changes whenever a task or PR changes state, so a run is summed up once per finish. */
export function summaryKey(b: Board): string {
  return JSON.stringify([b.tasks.map((t) => [t.taskId, t.status, t.updatedAt]), b.prs.map((p) => [p.number, p.state])]);
}

const dur = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3600_000).toFixed(1)} h`);
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const when = (t: number, span: number) => (span > 20 * 3600_000 ? `${new Date(t).toLocaleDateString([], { month: "short", day: "numeric" })} ` : "") + clock(t);
const FINISHED = ["done", "rejected", "failed"];

/**
 * When the current run started: the latest task creation before which every earlier task had already
 * finished. Worked out from the board alone, so every machine draws the same line.
 */
export function runStart(b: Board): number {
  const ts = [...b.tasks].sort((x, y) => x.createdAt - y.createdAt);
  let start = ts[0]?.createdAt ?? 0;
  for (const t of ts) if (ts.every((u) => u.createdAt >= t.createdAt || (FINISHED.includes(u.status) && u.updatedAt <= t.createdAt))) start = t.createdAt;
  return start;
}

/** How a person confirmed, for people to read. */
export function describeConfirmation(c: Confirmation | undefined, via: string | undefined, b: Board): string {
  if (c?.via === "1claw") return `in 1Claw: approval ${c.approvalId?.slice(0, 8) ?? "?"}…${c.authMethod ? `, ${c.authMethod} step-up` : ""}, receipt checked`;
  if (c?.via === "passkey") {
    const label = Object.values(b.operatorKeys).flat().find((k) => k.credentialId === c.credentialId)?.label;
    return `with a passkey${label ? ` (${label})` : ""}, signature checked`;
  }
  return via === "tui" || !via ? "in the TUI" : `with ${via}`;
}

/** A markdown account of a run: what was done, by whom, how it was checked, and what a person decided. */
export function runSummary(b: Board, o: { a2a?: Array<A2ACall & { at: number; who: string; peerName: string }>; machine?: string } = {}): string {
  const team = b.project?.team ?? {};
  const n = (id?: string) => (id ? (team[id]?.name ?? b.members.find((m) => m.id === id)?.name ?? id.slice(0, 10)) : "nobody");
  // This run only: tasks since runStart, the PRs opened for them or after, the questions asked since.
  const start = runStart(b);
  const tasks = b.tasks.filter((t) => t.createdAt >= start);
  const ids = new Set(tasks.map((t) => t.taskId));
  const prs = b.prs.filter((p) => (p.taskId && ids.has(p.taskId)) || p.openedAt >= start);
  const decisions = b.decisions.filter((d) => d.askedAt >= start || (d.answeredAt ?? 0) >= start || (d.taskId && ids.has(d.taskId)));
  const end = Math.max(start, ...tasks.map((t) => t.updatedAt), ...prs.map((p) => p.mergedAt ?? 0));
  const earlier = { tasks: b.tasks.length - tasks.length, prs: b.prs.filter((p) => p.state === "merged" && !prs.includes(p)).length };
  const out: string[] = [
    `# Run summary: ${b.project?.repo ?? b.name}`,
    "",
    `${tasks.length} task${tasks.length === 1 ? "" : "s"}, ${prs.filter((p) => p.state === "merged").length} PRs merged, from ${when(start, end - start)} to ${when(end, end - start)} (${dur(end - start)}).` +
      (earlier.tasks ? ` Earlier runs on this board: ${earlier.tasks} tasks, ${earlier.prs} PRs merged (not listed).` : ""),
    "",
  ];
  const waits = decisions.filter((d) => d.answeredAt && d.answeredAt - d.askedAt > 30 * 60_000);
  if (waits.length) out.push(`Waiting for a person: ${waits.map((d) => `${d.decisionId} took ${dur(d.answeredAt! - d.askedAt)} to answer`).join(", ")}.`, "");

  out.push("## Tasks", "", "| Task | Who | Result | PR | Took |", "|---|---|---|---|---|");
  for (const t of tasks) {
    const pr = b.prs.find((p) => p.taskId === t.taskId);
    const result = t.status === "done" ? (t.result?.summary ?? "done") : t.status;
    out.push(`| ${t.key ?? t.taskId}: ${t.title} | ${n(t.assignee)} | ${result.replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 160)} | ${pr ? `#${pr.number}` : "none"} | ${dur(t.updatedAt - t.createdAt)} |`);
  }

  if (prs.length) {
    out.push("", "## Pull requests", "");
    for (const p of prs) {
      const approvals = p.reviews.filter((r) => r.verdict === "approved");
      const last = approvals.at(-1);
      const ev = last?.evidence?.length ? `ran ${last.evidence.map((e) => `\`${e.command}\` ${e.ok ? "✓" : "✗"}`).join(", ")}` : "no evidence recorded";
      const human = p.stages.filter((s) => s.stage === "human" && s.ok).map((s) => `${n(s.by)}, ${describeConfirmation(s.confirmation, s.via, b)}${s.head ? `, head ${s.head.slice(0, 7)}` : ""}`);
      out.push(
        `- **#${p.number}** ${p.title ?? ""} by ${n(p.author)}: ${p.state}${p.mergedAt ? ` after ${dur(p.mergedAt - p.openedAt)}` : ""}. ` +
          `${approvals.length ? `Approved by ${[...new Set(approvals.map((r) => n(r.by)))].join(", ")} (${ev})` : "No approval"}${human.length ? `; a person approved it (${human.join(", ")})` : ""}${p.reviews.some((r) => r.verdict === "changes_requested") ? "; changes were requested first" : ""}.`,
      );
    }
  }

  if (decisions.length) {
    out.push("", "## Decisions", "");
    for (const d of decisions)
      out.push(d.answer ? `- ${d.decisionId}: ${d.question} → **${d.answer}** (${n(d.answeredBy)}, ${describeConfirmation(d.confirmation, d.answeredVia, b)}; asked by ${n(d.askedBy)})` : `- **Still open** (${d.decisionId}): ${d.question} (asked by ${n(d.askedBy)})`);
  }

  const calls = (o.a2a ?? []).filter((c) => c.direction === "in" && c.at >= start);
  if (calls.length) {
    const by = new Map<string, number>();
    for (const c of calls) if (!c.path.startsWith("/.well-known/")) by.set(`${c.peerName} → ${c.who}`, (by.get(`${c.peerName} → ${c.who}`) ?? 0) + 1);
    if (by.size) out.push("", `## A2A calls served${o.machine ? ` on ${o.machine}` : ""}`, "", ...[...by].map(([k, v]) => `- ${k}: ${v} call${v > 1 ? "s" : ""}`));
  }

  const trouble = [...b.violations.filter((v) => v.at >= start).map((v) => `- policy: ${v.reason}`), ...b.rejected.filter((r) => r.at >= start).slice(-10).map((r) => `- ignored ${r.type} from ${n(r.by)}: ${r.reason}`)];
  if (trouble.length) out.push("", "## Problems", "", ...trouble);
  return `${out.join("\n")}\n`;
}
