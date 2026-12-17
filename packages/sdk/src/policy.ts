import { createHash } from "node:crypto";
import { WhisperError } from "@1claw/whisper-core";
import { CONFIRM_METHODS, receiptKeyId, type ConfirmMethod, type OneClawTrust, type ReceiptKey } from "./human.js";

/**
 * Guardrails for a team (the `policy:` section of .whisper/team.yml). One description, enforced in four
 * places: GitHub rulesets (server side), git config and hooks in each agent's worktree, Claude Code
 * settings and a pre-tool hook per agent, and gates on the shared board that every agent folds the same way.
 */
export interface TeamPolicy {
  branches: {
    /** Branch agents start from and open PRs against. Default: the repo's default branch. */
    base?: string;
    /** No direct pushes, force-pushes or deletion. Default: [base or "main"]. */
    protected: string[];
    /** Branch name pattern: {agent} and {task} are filled in, e.g. "agent/{agent}/{task}". */
    name?: string;
  };
  commits: {
    sign: "off" | "ssh" | "gpg";
    /** per-agent: Whisper makes each agent its own SSH signing key and registers it on GitHub. user: your own git signing setup. */
    signingKey: "per-agent" | "user";
    convention: "none" | "conventional";
    scanSecrets: boolean;
  };
  paths: { readonly: string[] };
  stages: StageSpec[];
  merge: { method: "squash" | "merge" | "rebase"; deleteBranch: boolean };
  limits: { maxFilesPerPR?: number; maxLinesPerPR?: number };
  github: { enforce: "off" | "warn" | "require" | "apply" };
  /**
   * How a person confirms human actions (answers, human-stage approvals). Left out: any of them, and
   * typing in the TUI counts on its own. Without "tui", every board checks for a passkey or 1Claw proof.
   */
  confirm?: ConfirmMethod[];
  /** Whose 1Claw approvals count: 1Claw user ids (approvers), optionally an org and extra receipt keys. */
  oneclaw?: OneClawTrust;
}

/** The confirmation methods a policy accepts (all of them when it doesn't say). */
export function confirmMethods(p: TeamPolicy | undefined): ConfirmMethod[] {
  return p?.confirm?.length ? p.confirm : [...CONFIRM_METHODS];
}

export type StageSpec =
  | { kind: "review"; approvals: number; from: "other-account" | "any"; evidence?: boolean }
  | { kind: "checks"; contexts: string[] }
  | { kind: "qa"; by: string; run?: string }
  | { kind: "human"; paths?: string[]; machines?: string[] };

export const STAGE_KINDS = ["review", "checks", "qa", "human"] as const;

const CONVENTIONAL_RE = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([\w./-]+\))?!?: \S/;

/** Default policy when a team file has no `policy:` section: today's behavior (one approval). */
export function defaultPolicy(): TeamPolicy {
  return {
    branches: { protected: ["main"] },
    commits: { sign: "off", signingKey: "per-agent", convention: "none", scanSecrets: false },
    paths: { readonly: [] },
    stages: [{ kind: "review", approvals: 1, from: "other-account" }],
    merge: { method: "squash", deleteBranch: true },
    limits: {},
    github: { enforce: "off" },
  };
}

/**
 * Parses `policy:`. `agents` are the team's agent names (qa stages must name one), `machines` its machines.
 * Throws MALFORMED with the field that is wrong.
 */
export function parsePolicy(raw: unknown, o: { agents: string[]; machines: string[]; file?: string }): TeamPolicy {
  const fail = (msg: string): never => {
    throw new WhisperError("MALFORMED", `${o.file ?? "team.yml"}: policy.${msg}`);
  };
  const p = defaultPolicy();
  if (raw === undefined || raw === null) return p;
  if (typeof raw !== "object" || Array.isArray(raw)) fail("must be a map");
  const r = raw as Record<string, unknown>;
  const obj = (k: string): Record<string, unknown> => {
    const v = r[k];
    if (v === undefined || v === null) return {};
    if (typeof v !== "object" || Array.isArray(v)) fail(`${k} must be a map`);
    return v as Record<string, unknown>;
  };
  const strs = (v: unknown, where: string): string[] | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v === "string") return [v];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) fail(`${where} must be a list of strings`);
    return v as string[];
  };
  const oneOf = <T extends string>(v: unknown, allowed: readonly T[], where: string, dflt: T): T => {
    if (v === undefined || v === null) return dflt;
    if (v === false && allowed.includes("off" as T)) return "off" as T;
    if (typeof v !== "string" || !allowed.includes(v as T)) fail(`${where} must be one of ${allowed.join(", ")}`);
    return v as T;
  };
  const bool = (v: unknown, where: string, dflt: boolean) => {
    if (v === undefined || v === null) return dflt;
    if (typeof v !== "boolean") fail(`${where} must be true or false`);
    return v as boolean;
  };
  const posInt = (v: unknown, where: string) => {
    if (v === undefined || v === null) return undefined;
    if (!Number.isInteger(v) || (v as number) < 0) fail(`${where} must be a whole number`);
    return v as number;
  };
  const known = (m: Record<string, unknown>, keys: string[], where: string) => {
    for (const k of Object.keys(m)) if (!keys.includes(k)) fail(`${where}${where ? "." : ""}${k} is not a setting (use ${keys.join(", ")})`);
  };
  known(r, ["branches", "commits", "paths", "stages", "merge", "limits", "github", "confirm", "oneclaw"], "");

  const b = obj("branches");
  known(b, ["base", "protected", "name"], "branches");
  if (b.base !== undefined && (typeof b.base !== "string" || !b.base)) fail("branches.base must be a branch name");
  p.branches.base = b.base as string | undefined;
  p.branches.protected = strs(b.protected, "branches.protected") ?? [...new Set([p.branches.base ?? "main", "main"])];
  if (p.branches.base && !p.branches.protected.includes(p.branches.base)) p.branches.protected.push(p.branches.base);
  if (b.name !== undefined) {
    if (typeof b.name !== "string" || !b.name.includes("{task}")) fail('branches.name must be a pattern containing {task}, e.g. "agent/{agent}/{task}"');
    if (/[\s~^:?*[\\]|\.\.|\/\/|^\/|\/$/.test((b.name as string).replace(/\{(agent|task)\}/g, "x"))) fail("branches.name is not a valid git branch name");
    p.branches.name = b.name as string;
  }

  const c = obj("commits");
  known(c, ["sign", "signingKey", "convention", "scanSecrets"], "commits");
  p.commits.sign = c.sign === true ? "ssh" : oneOf(c.sign, ["off", "ssh", "gpg"] as const, "commits.sign", "off");
  p.commits.signingKey = oneOf(c.signingKey, ["per-agent", "user"] as const, "commits.signingKey", p.commits.sign === "gpg" ? "user" : "per-agent");
  if (p.commits.sign === "gpg" && p.commits.signingKey === "per-agent") fail('commits.signingKey "per-agent" only works with sign: ssh (gpg uses your own key: signingKey: user)');
  p.commits.convention = oneOf(c.convention, ["none", "conventional"] as const, "commits.convention", "none");
  p.commits.scanSecrets = bool(c.scanSecrets, "commits.scanSecrets", false);

  const pa = obj("paths");
  known(pa, ["readonly"], "paths");
  p.paths.readonly = strs(pa.readonly, "paths.readonly") ?? [];

  if (r.stages !== undefined && r.stages !== null) {
    if (!Array.isArray(r.stages)) fail("stages must be a list, e.g. [- review: { approvals: 1 }, - qa: { by: qa }]");
    p.stages = [];
    for (const [i, v] of (r.stages as unknown[]).entries()) {
      // Each entry is `kind` or `{ kind: { ...options } }`.
      const [kind, opts] = typeof v === "string" ? [v, {}] : v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 ? Object.entries(v as Record<string, unknown>)[0]! : fail(`stages[${i}] must be one of ${STAGE_KINDS.join(", ")} with its options`);
      const op = (opts ?? {}) as Record<string, unknown>;
      const where = `stages[${i}].${kind}`;
      if (Array.isArray(opts) && kind === "checks") {
        if (!opts.length) fail(`${where} needs the GitHub check names, e.g. - checks: [ci]`);
        p.stages.push({ kind: "checks", contexts: strs(opts, where)! });
        continue;
      }
      if (typeof op !== "object" || Array.isArray(op)) fail(`${where} options must be a map`);
      switch (kind) {
        case "review":
          known(op, ["approvals", "from", "evidence"], where);
          p.stages.push({
            kind, approvals: posInt(op.approvals, `${where}.approvals`) ?? 1, from: oneOf(op.from, ["other-account", "any"] as const, `${where}.from`, "other-account"),
            ...(bool(op.evidence, `${where}.evidence`, false) ? { evidence: true } : {}),
          });
          break;
        case "checks": {
          known(op, ["contexts"], where);
          const contexts = strs(op.contexts, `${where}.contexts`) ?? [];
          if (!contexts.length) fail(`${where} needs the GitHub check names, e.g. - checks: [ci]`);
          p.stages.push({ kind, contexts });
          break;
        }
        case "qa":
          known(op, ["by", "run"], where);
          if (typeof op.by !== "string" || !o.agents.includes(op.by)) fail(`${where}.by must name one of the agents (${o.agents.join(", ")})`);
          if (op.run !== undefined && typeof op.run !== "string") fail(`${where}.run must be a command`);
          p.stages.push({ kind, by: op.by as string, run: op.run as string | undefined });
          break;
        case "human": {
          known(op, ["paths", "machines", "when"], where);
          // `when: "paths: a/** | b/**"` is accepted as shorthand for paths.
          let paths = strs(op.paths, `${where}.paths`);
          if (typeof op.when === "string") {
            const m = /^\s*paths?\s*:\s*(.+)$/.exec(op.when);
            if (!m) fail(`${where}.when must look like "paths: src/auth/** | migrations/**"`);
            paths = [...(paths ?? []), ...m![1]!.split("|").map((x) => x.trim()).filter(Boolean)];
          } else if (op.when !== undefined) fail(`${where}.when must be a string`);
          const machines = strs(op.machines, `${where}.machines`);
          for (const m of machines ?? []) if (!o.machines.includes(m)) fail(`${where}.machines: no machine "${m}" (${o.machines.join(", ")})`);
          p.stages.push({ kind, paths, machines });
          break;
        }
        default:
          fail(`stages[${i}]: unknown stage "${kind}" (use ${STAGE_KINDS.join(", ")})`);
      }
    }
  }

  const mg = obj("merge");
  known(mg, ["method", "deleteBranch"], "merge");
  p.merge.method = oneOf(mg.method, ["squash", "merge", "rebase"] as const, "merge.method", "squash");
  p.merge.deleteBranch = bool(mg.deleteBranch, "merge.deleteBranch", true);

  const l = obj("limits");
  known(l, ["maxFilesPerPR", "maxLinesPerPR"], "limits");
  p.limits = { maxFilesPerPR: posInt(l.maxFilesPerPR, "limits.maxFilesPerPR"), maxLinesPerPR: posInt(l.maxLinesPerPR, "limits.maxLinesPerPR") };

  const g = obj("github");
  known(g, ["enforce"], "github");
  p.github.enforce = oneOf(g.enforce, ["off", "warn", "require", "apply"] as const, "github.enforce", "warn");

  const cf = strs(r.confirm, "confirm");
  if (cf) {
    if (!cf.length) fail(`confirm must list at least one of ${CONFIRM_METHODS.join(", ")}`);
    for (const m of cf) if (!CONFIRM_METHODS.includes(m as ConfirmMethod)) fail(`confirm: "${m}" is not a method (use ${CONFIRM_METHODS.join(", ")})`);
    p.confirm = [...new Set(cf as ConfirmMethod[])];
  }

  if (r.oneclaw !== undefined && r.oneclaw !== null) {
    const oc = obj("oneclaw");
    known(oc, ["approvers", "org", "keys", "auth"], "oneclaw");
    const t: OneClawTrust = {};
    const approvers = strs(oc.approvers, "oneclaw.approvers");
    if (approvers) t.approvers = [...new Set(approvers.map((x) => x.trim().toLowerCase()).filter(Boolean))];
    if (oc.org !== undefined) {
      if (typeof oc.org !== "string" || !oc.org.trim()) fail("oneclaw.org must be a 1Claw organization id");
      t.org = (oc.org as string).trim();
    }
    const auth = strs(oc.auth, "oneclaw.auth");
    if (auth) t.auth = auth;
    if (oc.keys !== undefined) {
      if (!Array.isArray(oc.keys)) fail("oneclaw.keys must be a list of {kid, x}");
      t.keys = (oc.keys as unknown[]).map((k, i): ReceiptKey => {
        const m = (k ?? {}) as Record<string, unknown>;
        if (typeof m.kid !== "string" || typeof m.x !== "string") fail(`oneclaw.keys[${i}] needs kid and x`);
        if (receiptKeyId(m.x as string) !== m.kid) fail(`oneclaw.keys[${i}]: kid isn't the thumbprint of x`);
        return { kid: m.kid as string, x: m.x as string, ...(typeof (m.retiredAt ?? m.retired_at) === "string" ? { retiredAt: (m.retiredAt ?? m.retired_at) as string } : {}) };
      });
    }
    p.oneclaw = t;
  }
  return p;
}

/** Stable short hash of a policy, so machines can tell they enforce the same rules. */
export function policyHash(p: TeamPolicy): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;
  return createHash("sha256").update(JSON.stringify(canon(p))).digest("hex").slice(0, 12);
}

/** The branch an agent should use for a task, from the policy's name pattern (default task/<taskId>). */
export function branchFor(p: TeamPolicy | undefined, agent: string, taskId: string): string {
  return (p?.branches.name ?? "task/{task}").replace(/\{agent\}/g, agent).replace(/\{task\}/g, taskId);
}

/** A regex source matching the branch names `agent` may push under the pattern. */
export function branchRegex(p: TeamPolicy | undefined, agent: string): string | undefined {
  if (!p?.branches.name) return undefined;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `^${p.branches.name.split(/(\{agent\}|\{task\})/).map((part) => (part === "{agent}" ? esc(agent) : part === "{task}" ? "[A-Za-z0-9._-]+" : esc(part))).join("")}$`;
}

/**
 * A regex source for a repo path glob: `**` matches across directories, `*` and `?` within one, a trailing
 * `/` (or no glob characters) also covers everything under that directory.
 */
export function globRegex(glob: string): string {
  let g = glob.replace(/^\.?\//, "");
  const dirish = g.endsWith("/") || !/[*?[]/.test(g);
  g = g.replace(/\/$/, "");
  let out = "";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i]!;
    if (ch === "*" && g[i + 1] === "*") {
      out += g[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += g[i + 2] === "/" ? 2 : 1;
    } else if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return `^${out}${dirish ? "(?:/.*)?" : ""}$`;
}

export function globMatch(glob: string, path: string): boolean {
  return new RegExp(globRegex(glob)).test(path.replace(/^\.?\//, ""));
}

export function isConventional(subject: string): boolean {
  return CONVENTIONAL_RE.test(subject);
}
export const CONVENTIONAL_HINT = "type(scope): summary, with type one of feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert";

/** Human-readable lines describing the policy, for briefs and `whisper policy show`. */
export function describePolicy(p: TeamPolicy, o: { agent?: string; isLead?: boolean } = {}): string[] {
  const out: string[] = [];
  const base = p.branches.base ?? "main";
  out.push(`Branch from and open PRs against \`${base}\` (\`gh pr create --base ${base}\`). Never push to ${p.branches.protected.map((b) => `\`${b}\``).join(", ")}, never force-push.`);
  if (p.branches.name) out.push(`Branch names must be \`${p.branches.name}\`${o.agent ? `, e.g. \`${branchFor(p, o.agent, "T-abc123")}\`` : ""}.`);
  if (p.commits.sign !== "off") out.push(`Commits are signed automatically (${p.commits.sign}${p.commits.signingKey === "per-agent" ? ", your own key" : ""}). Never disable signing or skip hooks (\`--no-verify\`, \`--no-gpg-sign\`, \`-c commit.gpgsign=false\`).`);
  if (p.commits.convention === "conventional") out.push(`Commit messages follow Conventional Commits: \`${CONVENTIONAL_HINT}\`.`);
  if (p.commits.scanSecrets) out.push("Commits are scanned for secrets; a hit blocks the commit. Never commit keys or tokens.");
  if (p.paths.readonly.length) out.push(`Read-only for agents: ${p.paths.readonly.map((x) => `\`${x}\``).join(", ")}. Ask a human if one needs changing.`);
  if (p.limits.maxFilesPerPR || p.limits.maxLinesPerPR) out.push(`Keep PRs small: at most ${[p.limits.maxFilesPerPR && `${p.limits.maxFilesPerPR} files`, p.limits.maxLinesPerPR && `${p.limits.maxLinesPerPR} changed lines`].filter(Boolean).join(" and ")}. Split bigger work into several PRs.`);
  const gates = p.stages.map((s) =>
    s.kind === "review" ? `${s.approvals} approval${s.approvals === 1 ? "" : "s"}${s.from === "other-account" ? " from another GitHub account" : ""}${s.evidence ? " with evidence (what the reviewer ran, all passing)" : ""}`
      : s.kind === "checks" ? `GitHub checks green (${s.contexts.join(", ")})`
        : s.kind === "qa" ? `QA sign-off by ${s.by}${s.run ? ` (\`${s.run}\`)` : ""}`
          : `a human's approval${p.confirm && !p.confirm.includes("tui") ? ` (confirmed with ${p.confirm.join(" or ")})` : ""}${s.paths?.length ? ` when it touches ${s.paths.map((x) => `\`${x}\``).join(", ")}` : ""}`);
  if (gates.length) out.push(`A PR merges only after, in order: ${gates.join(" → ")}. The board shows what each PR waits for.`);
  out.push(`Merge with \`gh pr merge <n> --${p.merge.method}${p.merge.deleteBranch ? " --delete-branch" : ""}\` (lead only, only when the board says it's ready).`);
  return out;
}
