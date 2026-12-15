// GitHub side of the guardrails: a repository ruleset named "whisper" that makes the policy binding on the
// server (agents can't get around it, whatever their machine runs).
import { execFile } from "node:child_process";
import type { TeamPolicy, TeamSpec } from "@1claw/whisper-sdk";

export const RULESET_NAME = "whisper";

type Rule = { type: string; parameters?: Record<string, unknown> };

async function gh(args: string[], input?: string): Promise<{ ok: true; out: string } | { ok: false; status?: number; message: string }> {
  return new Promise((resolve) => {
    const p = execFile("gh", args, { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve({ ok: true, out: stdout });
      const text = `${stdout}\n${stderr}`;
      const status = Number(/HTTP (\d{3})/.exec(text)?.[1]) || undefined;
      let message = stderr.trim().split("\n").pop() ?? err.message;
      try {
        const j = JSON.parse(stdout) as { message?: string; errors?: unknown[] };
        if (j.message) message = `${j.message}${j.errors?.length ? `: ${JSON.stringify(j.errors)}` : ""}`;
      } catch {
        /* not JSON */
      }
      resolve({ ok: false, status, message });
    });
    if (input !== undefined) {
      p.stdin!.write(input);
      p.stdin!.end();
    }
  });
}

/** Approvals GitHub can actually require: none if every agent pushes as the same account. */
export function requiredApprovals(team: TeamSpec): { count: number; note?: string } {
  const st = team.policy?.stages.find((s) => s.kind === "review");
  const want = st?.kind === "review" ? st.approvals : 0;
  const accounts = new Set(Object.values(team.agents).map((a) => a.github?.toLowerCase()).filter(Boolean));
  if (want > 0 && accounts.size < 2) return { count: 0, note: `every agent pushes as ${[...accounts][0] ?? "the same account"}, and GitHub doesn't count an account's approval of its own PR, so the ruleset requires a PR without approvals; the board still enforces reviews` };
  if (want > accounts.size - 1) return { count: accounts.size - 1, note: `GitHub can require at most ${accounts.size - 1} approval(s) from the team's ${accounts.size} accounts` };
  return { count: want };
}

export function desiredRules(team: TeamSpec): { rules: Rule[]; notes: string[] } {
  const p = team.policy as TeamPolicy;
  const notes: string[] = [];
  const appr = requiredApprovals(team);
  if (appr.note) notes.push(appr.note);
  const rules: Rule[] = [
    { type: "deletion" },
    { type: "non_fast_forward" },
    {
      type: "pull_request",
      parameters: {
        required_approving_review_count: appr.count,
        dismiss_stale_reviews_on_push: true,
        require_code_owner_review: false,
        require_last_push_approval: false,
        required_review_thread_resolution: false,
        allowed_merge_methods: [p.merge.method],
      },
    },
  ];
  if (p.commits.sign !== "off") rules.push({ type: "required_signatures" });
  const checks = p.stages.find((s) => s.kind === "checks");
  if (checks?.kind === "checks") rules.push({ type: "required_status_checks", parameters: { strict_required_status_checks_policy: false, do_not_enforce_on_create: false, required_status_checks: checks.contexts.map((context) => ({ context })) } });
  if (p.merge.method !== "merge") rules.push({ type: "required_linear_history" });
  if (p.paths.readonly.length) notes.push("read-only paths are enforced on each machine (hooks and the agent guard); GitHub's file-path push rules need an organization plan");
  return { rules, notes };
}

export function rulesetBody(team: TeamSpec, rules: Rule[]) {
  return {
    name: RULESET_NAME,
    target: "branch",
    enforcement: "active",
    bypass_actors: [],
    conditions: { ref_name: { include: (team.policy as TeamPolicy).branches.protected.map((b) => `refs/heads/${b}`), exclude: [] } },
    rules,
  };
}

export interface GithubCheck {
  /** Missing protections, one line each. Empty: GitHub enforces the policy. */
  gaps: string[];
  notes: string[];
  admin: boolean;
  missingBranches: string[];
  rulesetId?: number;
}

/** Compares the rules GitHub applies to each protected branch with what the policy needs. */
export async function checkGithub(slug: string, team: TeamSpec): Promise<GithubCheck> {
  const p = team.policy as TeamPolicy;
  const { rules: want, notes } = desiredRules(team);
  const repo = await gh(["api", `repos/${slug}`, "--jq", "{admin: .permissions.admin, default: .default_branch}"]);
  const info = repo.ok ? (JSON.parse(repo.out) as { admin: boolean; default: string }) : { admin: false, default: "main" };
  const gaps: string[] = [];
  const missingBranches: string[] = [];
  for (const b of p.branches.protected) {
    const exists = await gh(["api", `repos/${slug}/branches/${encodeURIComponent(b)}`, "--jq", ".protected"]);
    if (!exists.ok && exists.status === 404) {
      missingBranches.push(b);
      gaps.push(`${b}: branch doesn't exist yet`);
      continue;
    }
    if (exists.ok && exists.out.trim() === "true") notes.push(`${b} also has classic branch protection; Whisper only manages its "${RULESET_NAME}" ruleset`);
    const r = await gh(["api", `repos/${slug}/rules/branches/${encodeURIComponent(b)}`]);
    if (!r.ok) {
      gaps.push(/upgrade|GitHub Pro/i.test(r.message) ? `${b}: GitHub can't enforce rules on this private repo on the free plan (needs GitHub Pro/Team, or a public repo); the agents' machines still enforce the policy` : `${b}: couldn't read its rules (${r.message})`);
      continue;
    }
    const have = JSON.parse(r.out) as Rule[];
    for (const w of want) {
      const h = have.filter((x) => x.type === w.type);
      if (!h.length) {
        gaps.push(`${b}: no ${w.type.replace(/_/g, " ")} rule`);
        continue;
      }
      if (w.type === "pull_request") {
        const need = Number(w.parameters!.required_approving_review_count);
        const got = Math.max(...h.map((x) => Number(x.parameters?.required_approving_review_count ?? 0)));
        if (got < need) gaps.push(`${b}: PRs need ${got} approval(s), policy wants ${need}`);
      }
      if (w.type === "required_status_checks") {
        const got = new Set(h.flatMap((x) => ((x.parameters?.required_status_checks ?? []) as Array<{ context: string }>).map((c) => c.context)));
        const miss = (w.parameters!.required_status_checks as Array<{ context: string }>).map((c) => c.context).filter((c) => !got.has(c));
        if (miss.length) gaps.push(`${b}: checks not required: ${miss.join(", ")}`);
      }
    }
  }
  let rulesetId: number | undefined;
  const list = await gh(["api", `repos/${slug}/rulesets`, "--jq", `.[] | select(.name == "${RULESET_NAME}") | .id`]);
  if (list.ok && list.out.trim()) rulesetId = Number(list.out.trim().split("\n")[0]);
  return { gaps, notes, admin: !!info.admin, missingBranches, rulesetId };
}

/** Creates or updates the "whisper" ruleset (needs admin), creating missing protected branches from the default branch first. */
export async function applyGithub(slug: string, team: TeamSpec, check?: GithubCheck): Promise<{ ok: boolean; message: string }> {
  const c = check ?? (await checkGithub(slug, team));
  if (!c.admin) return { ok: false, message: `you need admin rights on ${slug} to set rulesets` };
  const done: string[] = [];
  if (c.missingBranches.length) {
    const def = await gh(["api", `repos/${slug}`, "--jq", ".default_branch"]);
    const sha = def.ok ? await gh(["api", `repos/${slug}/git/ref/heads/${def.out.trim()}`, "--jq", ".object.sha"]) : def;
    if (!sha.ok) return { ok: false, message: `couldn't read the default branch: ${sha.message}` };
    for (const b of c.missingBranches) {
      const r = await gh(["api", "-X", "POST", `repos/${slug}/git/refs`, "-f", `ref=refs/heads/${b}`, "-f", `sha=${sha.out.trim()}`]);
      if (!r.ok) return { ok: false, message: `couldn't create branch ${b}: ${r.message}` };
      done.push(`created ${b} from ${def.ok ? def.out.trim() : "the default branch"}`);
    }
  }
  let { rules } = desiredRules(team);
  const send = (body: unknown) => (c.rulesetId ? gh(["api", "-X", "PUT", `repos/${slug}/rulesets/${c.rulesetId}`, "--input", "-"], JSON.stringify(body)) : gh(["api", "-X", "POST", `repos/${slug}/rulesets`, "--input", "-"], JSON.stringify(body)));
  let r = await send(rulesetBody(team, rules));
  if (!r.ok && r.status === 422 && /allowed_merge_methods/.test(r.message)) {
    // Older GitHub Enterprise servers don't know this parameter.
    rules = rules.map((x) => (x.type === "pull_request" ? { ...x, parameters: { ...x.parameters, allowed_merge_methods: undefined } } : x));
    r = await send(rulesetBody(team, rules));
  }
  if (!r.ok) {
    const plan = /upgrade|GitHub Pro|not available/i.test(r.message) ? " (rulesets on private repos need GitHub Pro, Team or Enterprise; or make the repo public)" : "";
    return { ok: false, message: `GitHub refused the ruleset: ${r.message}${plan}` };
  }
  done.push(`${c.rulesetId ? "updated" : "created"} ruleset "${RULESET_NAME}" on ${(team.policy as TeamPolicy).branches.protected.join(", ")}`);
  return { ok: true, message: done.join("; ") };
}
