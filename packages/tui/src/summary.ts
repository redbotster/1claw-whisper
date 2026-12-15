import type { A2ACall } from "@1claw/whisper-a2a";
import type { Board } from "@1claw/whisper-sdk";

/** Changes whenever a task or PR changes state, so a run is summed up once per finish. */
export function summaryKey(b: Board): string {
  return JSON.stringify([b.tasks.map((t) => [t.taskId, t.status, t.updatedAt]), b.prs.map((p) => [p.number, p.state])]);
}

const dur = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3600_000).toFixed(1)} h`);
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** A markdown account of a run: what was done, by whom, how it was checked, and what a person decided. */
export function runSummary(b: Board, o: { a2a?: Array<A2ACall & { at: number; who: string; peerName: string }>; machine?: string } = {}): string {
  const team = b.project?.team ?? {};
  const n = (id?: string) => (id ? (team[id]?.name ?? b.members.find((m) => m.id === id)?.name ?? id.slice(0, 10)) : "nobody");
  const start = Math.min(...b.tasks.map((t) => t.createdAt));
  const end = Math.max(...b.tasks.map((t) => t.updatedAt), ...b.prs.map((p) => p.mergedAt ?? 0));
  const out: string[] = [`# Run summary: ${b.project?.repo ?? b.name}`, "", `${b.tasks.length} tasks, ${b.prs.filter((p) => p.state === "merged").length} PRs merged, from ${clock(start)} to ${clock(end)} (${dur(end - start)}).`, ""];

  out.push("## Tasks", "", "| Task | Who | Result | PR | Took |", "|---|---|---|---|---|");
  for (const t of b.tasks) {
    const pr = b.prs.find((p) => p.taskId === t.taskId);
    const result = t.status === "done" ? (t.result?.summary ?? "done") : t.status;
    out.push(`| ${t.key ?? t.taskId}: ${t.title} | ${n(t.assignee)} | ${result.replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 160)} | ${pr ? `#${pr.number}` : "none"} | ${dur(t.updatedAt - t.createdAt)} |`);
  }

  if (b.prs.length) {
    out.push("", "## Pull requests", "");
    for (const p of b.prs) {
      const approvals = p.reviews.filter((r) => r.verdict === "approved");
      const last = approvals.at(-1);
      const ev = last?.evidence?.length ? `ran ${last.evidence.map((e) => `\`${e.command}\` ${e.ok ? "✓" : "✗"}`).join(", ")}` : "no evidence recorded";
      const human = p.stages.filter((s) => s.stage === "human" && s.ok).map((s) => n(s.by));
      out.push(
        `- **#${p.number}** ${p.title ?? ""} by ${n(p.author)}: ${p.state}${p.mergedAt ? ` after ${dur(p.mergedAt - p.openedAt)}` : ""}. ` +
          `${approvals.length ? `Approved by ${[...new Set(approvals.map((r) => n(r.by)))].join(", ")} (${ev})` : "No approval"}${human.length ? `; a person approved it (${human.join(", ")})` : ""}${p.reviews.some((r) => r.verdict === "changes_requested") ? "; changes were requested first" : ""}.`,
      );
    }
  }

  if (b.decisions.length) {
    out.push("", "## Decisions", "");
    for (const d of b.decisions) out.push(d.answer ? `- ${d.question} → **${d.answer}** (${n(d.answeredBy)}, asked by ${n(d.askedBy)})` : `- **Still open**: ${d.question} (asked by ${n(d.askedBy)})`);
  }

  const calls = (o.a2a ?? []).filter((c) => c.direction === "in" && c.at >= start);
  if (calls.length) {
    const by = new Map<string, number>();
    for (const c of calls) if (!c.path.startsWith("/.well-known/")) by.set(`${c.peerName} → ${c.who}`, (by.get(`${c.peerName} → ${c.who}`) ?? 0) + 1);
    if (by.size) out.push("", `## A2A calls served${o.machine ? ` on ${o.machine}` : ""}`, "", ...[...by].map(([k, v]) => `- ${k}: ${v} call${v > 1 ? "s" : ""}`));
  }

  const trouble = [...b.violations.map((v) => `- policy: ${v.reason}`), ...b.rejected.slice(-10).map((r) => `- ignored ${r.type} from ${n(r.by)}: ${r.reason}`)];
  if (trouble.length) out.push("", "## Problems", "", ...trouble);
  return `${out.join("\n")}\n`;
}
