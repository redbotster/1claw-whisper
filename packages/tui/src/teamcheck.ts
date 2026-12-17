import { existsSync } from "node:fs";
import { join } from "node:path";
import { globMatch, pathsOverlap, type TeamSpec } from "@1claw/whisper-sdk";

export interface CheckItem {
  level: "ok" | "info" | "warn" | "error";
  text: string;
  fix?: string;
}

/**
 * What a team file sets up, and what it can't: problems that would only show up mid-run (a task whose
 * files its assignee may not touch), settings that silently lose something (squash merges drop the agents'
 * signatures), and where each guardrail is actually enforced. Offline: GitHub is checked separately.
 */
export function checkTeam(root: string, t: TeamSpec): CheckItem[] {
  const out: CheckItem[] = [];
  const p = t.policy;
  if (t.spec) out.push(existsSync(join(root, t.spec)) ? { level: "ok", text: `spec ${t.spec} exists` } : { level: "error", text: `spec: ${t.spec} doesn't exist`, fix: `add ${t.spec}, or fix spec: in team.yml` });
  else out.push({ level: "warn", text: "no spec: the agents have no written contract to build and review against", fix: "spec: SPEC.md" });

  // Tasks whose files their assignee can't claim: they'd stall at the first claim.
  const owners = (path: string) => Object.entries(t.agents).filter(([, a]) => (a.owns ?? []).some((o) => pathsOverlap(o, path))).map(([n]) => n);
  for (const task of t.tasks) {
    if (!task.assignee) continue;
    const a = t.agents[task.assignee]!;
    for (const f of task.files ?? []) {
      const own = owners(f);
      if (own.length && !own.includes(task.assignee) && !(a.can ?? []).includes("claim-any")) {
        out.push({ level: "error", text: `task ${task.id}: ${task.assignee} can't claim ${f} (owned by ${own.join(", ")})`, fix: `assign it to ${own[0]}, or give ${task.assignee} that path in owns:` });
      }
      if (p?.paths.readonly.some((g) => globMatch(g, f))) out.push({ level: "error", text: `task ${task.id}: ${f} is read-only for agents (policy.paths.readonly)`, fix: "a person changes it, or take it out of readonly" });
    }
  }
  for (const [n, a] of Object.entries(t.agents)) for (const o of a.owns ?? []) if (!existsSync(join(root, o.replace(/\/\*\*$/, "").replace(/\/$/, "")))) out.push({ level: "info", text: `${n} owns ${o}, which doesn't exist yet` });
  if (!t.tasks.length) out.push({ level: "warn", text: "no tasks: the agents will have nothing to start on" });
  if (!t.finish) out.push({ level: "info", text: "no finish: command: nothing checks the result on main at the end", fix: "finish: npm test" });

  if (!p) {
    out.push({ level: "info", text: "no policy: one approval per PR, enforced only by the board and the agents' guard" });
    return out;
  }
  // What is enforced where.
  const gh = p.github.enforce;
  out.push({
    level: "info",
    text: `guardrails are enforced on every machine running whisper up (agents' tool guard, git hooks, board gates)${gh === "off" ? "; GitHub isn't checked" : gh === "warn" ? "; GitHub only if its ruleset exists (whisper policy check), else it's local only" : `; GitHub ${gh === "apply" ? "rulesets are created by the lead's machine" : "rulesets are required"}`}`,
  });
  if (gh === "off" || gh === "warn") out.push({ level: "warn", text: "a person (or anything else with push access) can still push to main or merge without review: GitHub doesn't enforce the policy", fix: "whisper policy apply (repo admin; private repos need a paid plan), and github: { enforce: require }" });
  if (p.commits.sign !== "off" && p.merge.method !== "merge") {
    out.push({ level: "warn", text: `commits are signed, but merge: ${p.merge.method} replaces the agents' commits on main with ones GitHub makes: their signatures and trailers don't reach main`, fix: "merge: { method: merge } keeps them" });
  }
  const review = p.stages.find((s) => s.kind === "review");
  if (!review) out.push({ level: "warn", text: "no review stage: PRs merge without anyone else looking", fix: "stages: [- review: { approvals: 1 }]" });
  else if (review.kind === "review" && !review.evidence) out.push({ level: "info", text: "reviews needn't say what they ran", fix: "- review: { approvals: 1, evidence: true } counts an approval only with passing evidence (self-reported)" });
  const human = p.stages.find((s) => s.kind === "human");
  if (human?.kind === "human" && human.paths?.length) {
    const touched = t.tasks.flatMap((x) => x.files ?? []);
    if (touched.length && !touched.some((f) => human.paths!.some((g) => globMatch(g, f)))) out.push({ level: "info", text: `the human stage (${human.paths.join(", ")}) matches none of the tasks' files yet` });
  }
  // How a person confirms answers and approvals.
  if (p) {
    const cf = p.confirm ?? ["tui", "passkey", "1claw"];
    if (!cf.includes("tui")) out.push({ level: "info", text: `answers and human approvals need a ${cf.join(" or ")} confirmation, checked by every machine${cf.includes("passkey") ? ": run /passkey add in whisper up on each machine with a person" : ""}` });
    else if (human || t.tasks.length) out.push({ level: "info", text: "the TUI answers and approves without proof; an assistant or script on the operator endpoint must still confirm with a passkey or 1Claw", fix: "confirm: [passkey] makes every machine check a passkey signature, TUI included" });
    if (cf.includes("1claw") && !p.oneclaw?.approvers?.length)
      out.push({
        level: cf.includes("tui") ? "info" : "warn",
        text: cf.includes("tui") ? "1Claw approvals count only like a TUI answer: no 1Claw approvers are listed" : "1Claw confirmations will be refused: no 1Claw approvers are listed",
        fix: "oneclaw: { approvers: [<your 1Claw user id>] } (whisper up prints it after your first 1Claw approval)",
      });
  }
  for (const [n, a] of Object.entries(t.a2a ?? {})) {
    if (a.command) out.push({ level: "info", text: `a2a.${n} runs \`${a.command}\` on ${a.machine} once the person there allows it (/a2a allow ${n})` });
    else out.push({ level: "info", text: `a2a.${n}: start ${a.url} on ${a.machine} yourself (or add command: so whisper up runs it)` });
  }
  return out;
}

export function formatChecks(items: CheckItem[], color: boolean): string[] {
  const c = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const mark = { ok: c("32", "✓"), info: c("2", "·"), warn: c("33", "!"), error: c("31", "✗") };
  return items.map((i) => `  ${mark[i.level]} ${i.text}${i.fix && i.level !== "ok" ? `\n      ${c(i.level === "error" ? "33" : "2", "fix:")} ${i.fix}` : ""}`);
}
