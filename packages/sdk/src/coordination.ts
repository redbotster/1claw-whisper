import { randomBytes, toB64u, WhisperError } from "@1claw/whisper-core";
import type { GroupInfo, StoredMessage, WhisperAgent } from "./agent.js";
import { branchFor, confirmMethods, globMatch, type StageSpec, type TeamPolicy } from "./policy.js";
import { checkHumanProof, readPasskeyKey, readProof, type Confirmation, type ConfirmMethod, type HumanAction, type HumanProof, type PasskeyKey } from "./human.js";
import { MessageTypes, type TaskArtifact, type TaskRequestBody, type TaskResultBody, type TaskStatus, type TaskUpdateBody } from "./protocol.js";

/**
 * Multi-agent coordination on a shared code repository.
 *
 * A project is an encrypted group bound to a repo. Its board (tasks,
 * assignees, and claims on files and branches) is computed by replaying
 * the group's message history, so there is no separate state to sync:
 * any two agents that have seen the same messages compute the same board.
 * Claim races resolve deterministically (earliest claim wins).
 */

export const CoordinationTypes = {
  ProjectInfo: "project.info",
  Claim: "work.claim",
  Release: "work.release",
  /** The task's creator or the lead gives a task to someone else. */
  TaskAssign: "task.assign",
  PrOpened: "pr.opened",
  ReviewRequested: "review.requested",
  ReviewResult: "review.result",
  PrMerged: "pr.merged",
  /** A policy stage (checks, qa, human) passed or failed for a PR. */
  StageResult: "stage.result",
  /** A finished task is open again (lead, its creator, or a person at a TUI). */
  TaskReopen: "task.reopen",
  /** An agent asks a person to decide something the spec leaves open. */
  DecisionAsk: "decision.ask",
  /** A person at a TUI decides. The answer binds the whole team. */
  DecisionAnswer: "decision.answer",
  /** An operator registers a passkey: the public key every board checks its confirmations against. */
  OperatorKey: "operator.key",
} as const;

/** What a team member may do beyond the basics (claim their own paths, work their tasks, comment). */
export type Permission = "merge" | "create-task" | "review" | "claim-any";
export const PERMISSIONS: readonly Permission[] = ["merge", "create-task", "review", "claim-any"];

export interface TeamMember {
  name: string;
  /** Free text shown to everyone, e.g. "Owns the HTTP API". */
  role?: string;
  machine?: string;
  /** GitHub account the agent pushes as. Reviews are routed to a different account (GitHub forbids self-approval). */
  github?: string;
  /** Paths this member owns. Others can't claim them (unless they have claim-any). */
  owns?: string[];
  /** Default when a team is set: ["review"]. The lead may do everything. */
  can?: Permission[];
  /** A person at a machine's TUI, not an agent: may only pass human stages. */
  operator?: boolean;
}

export interface ProjectInfoBody {
  repo: string;
  description?: string;
  defaultBranch?: string;
  /** Working agreement shown to every agent, e.g. "one branch per task, PRs need review". */
  conventions?: string;
  /** Roles by agent id. With a team set, permissions and path ownership are enforced on the board. */
  team?: Record<string, TeamMember>;
  /** Agent id of the lead (default: whoever opened the project). */
  lead?: string;
  /** Guardrails every member folds the board with (from team.yml's policy:). */
  policy?: TeamPolicy;
}

export interface TaskAssignBody {
  taskId: string;
  assignee: string;
  note?: string;
}

export interface PrOpenedBody {
  number: number;
  url?: string;
  title?: string;
  taskId?: string;
  branch?: string;
  /** Agent id asked to review. Picked from the team when left out. */
  reviewer?: string;
  /** Changed files (gh pr diff --name-only), for path-based stages and size limits. */
  files?: string[];
  additions?: number;
  deletions?: number;
}

export type StageName = "checks" | "qa" | "human";

export interface StageResultBody {
  number: number;
  stage: StageName;
  ok: boolean;
  summary?: string;
  /** The PR head commit the person approved (human stage). */
  head?: string;
  /** The person's confirmation (human stage), when the policy asks for one. */
  proof?: HumanProof;
}

/** Gets a person's confirmation of `action` (a passkey touch, a 1Claw approval); undefined sends without one. */
export type ProofProvider = (action: HumanAction, ctx: { board: Board; decision?: BoardDecision; pr?: BoardPr }) => Promise<HumanProof | undefined>;

export interface OperatorKeyBody {
  key: PasskeyKey;
  /** Signed by one of the operator's existing passkeys: needed for every key after the first. */
  proof?: HumanProof;
}

export interface ReviewRequestedBody {
  number: number;
  reviewer: string;
}

export type ReviewVerdict = "approved" | "changes_requested" | "commented";

export interface ReviewResultBody {
  number: number;
  verdict: ReviewVerdict;
  summary?: string;
  /** What the reviewer ran and how it went (e.g. npm test). Self-reported. */
  evidence?: ReviewEvidence[];
}

export interface ReviewEvidence {
  command: string;
  ok: boolean;
  /** The last lines of output, e.g. "# pass 76 / # fail 0". */
  output?: string;
}

export interface TaskReopenBody {
  taskId: string;
  note?: string;
}

export interface DecisionAskBody {
  decisionId: string;
  question: string;
  /** What the code does today, where it comes from, why it matters. */
  context?: string;
  options?: string[];
  taskId?: string;
  pr?: number;
}

export interface DecisionAnswerBody {
  decisionId: string;
  answer: string;
  /** Index into the question's options, when the answer picked one. */
  option?: number;
  /** The person's confirmation, when the policy asks for one. */
  proof?: HumanProof;
}

export interface BoardDecision extends DecisionAskBody {
  askedBy: string;
  askedAt: number;
  answer?: string;
  option?: number;
  answeredBy?: string;
  answeredAt?: number;
  /** How the person confirmed the answer. */
  answeredVia?: ConfirmMethod;
  /** The checked confirmation: 1Claw approval id and approver, or the passkey that signed. */
  confirmation?: Confirmation;
}

export interface PrMergedBody {
  number: number;
  sha?: string;
}

export interface ClaimBody {
  claimId: string;
  /** Files or directories (prefixes), relative to the repo root. "src/auth/" covers everything under it. */
  paths: string[];
  branch?: string;
  taskId?: string;
  note?: string;
  expiresAt?: number;
}

export interface ReleaseBody {
  claimIds: string[];
}

export interface BoardTask {
  taskId: string;
  title: string;
  /** team.yml's id for the task, when it came from there. */
  key?: string;
  description?: string;
  status: "open" | TaskStatus;
  assignee?: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  branch?: string;
  files?: string[];
  priority?: TaskRequestBody["priority"];
  /** Task ids that must be done first. */
  dependsOn?: string[];
  /** The dependencies that are not done yet. */
  blockedBy?: string[];
  notes: Array<{ by: string; at: number; status: string; note?: string }>;
  result?: { ok: boolean; summary: string; artifacts?: TaskArtifact[] };
}

export interface BoardPr {
  number: number;
  url?: string;
  title?: string;
  taskId?: string;
  branch?: string;
  author: string;
  reviewer?: string;
  state: "open" | "approved" | "changes_requested" | "merged";
  reviews: Array<{ by: string; at: number; verdict: ReviewVerdict; summary?: string; evidence?: ReviewEvidence[] }>;
  openedAt: number;
  updatedAt: number;
  mergedBy?: string;
  mergedAt?: number;
  sha?: string;
  files?: string[];
  additions?: number;
  deletions?: number;
  /** When the PR was last (re)announced: reviews and stages older than this are stale. */
  pushedAt: number;
  stages: Array<{ stage: StageName; by: string; at: number; ok: boolean; summary?: string; head?: string; via?: ConfirmMethod; confirmation?: Confirmation }>;
}

/** One gate a PR must pass before it merges, in policy order. */
export interface PrGate {
  gate: "review" | StageName | "size" | "dependency";
  ok: boolean;
  /** What is missing, e.g. "QA sign-off by qa". */
  detail: string;
  /** Agent id (or "human") whose action is needed. */
  who?: string;
}

/** A board message that was ignored because its sender wasn't allowed to do that. */
export interface BoardRejection {
  by: string;
  at: number;
  type: string;
  reason: string;
}

export interface BoardClaim extends ClaimBody {
  by: string;
  at: number;
  messageId: string;
  /** Another agent claimed an overlapping path/branch earlier; this claim lost. */
  supersededBy?: string;
}

export interface Board {
  groupId: string;
  name: string;
  project?: ProjectInfoBody;
  members: GroupInfo["members"];
  tasks: BoardTask[];
  /** Active claims only (released, expired and superseded ones are dropped). */
  claims: BoardClaim[];
  /** Claims that lost a race, so the loser can see why. */
  superseded: BoardClaim[];
  prs: BoardPr[];
  /** Agent id of the lead. */
  lead?: string;
  rejected: BoardRejection[];
  /** PRs merged before their policy gates passed (merges happen on GitHub; the board records the breach). */
  violations: BoardRejection[];
  activity: Array<{ at: number; by: string; type: string; summary: string }>;
  /** Questions for a person, open and answered, oldest first. Answers bind the team. */
  decisions: BoardDecision[];
  /** Each operator's registered passkeys (agent id → keys). */
  operatorKeys: Record<string, PasskeyKey[]>;
}

/** Whether `agentId` may do `perm` on this board. Without a team, everyone may do everything. */
export function can(board: Pick<Board, "project" | "lead">, agentId: string, perm: Permission): boolean {
  const team = board.project?.team;
  if (!team) return true;
  if (agentId === board.lead) return true;
  const m = team[agentId];
  if (!m || m.operator) return false;
  return (m.can ?? ["review"]).includes(perm);
}

/** Why `agentId` may not claim `paths` (another member owns them), or undefined if it may. */
export function claimRefusal(board: Pick<Board, "project" | "lead">, agentId: string, paths: string[]): string | undefined {
  const team = board.project?.team;
  if (!team || can(board, agentId, "claim-any")) return undefined;
  for (const p of paths) {
    const owners = Object.entries(team).filter(([, m]) => (m.owns ?? []).some((o) => pathsOverlap(o, p)));
    if (owners.length && !owners.some(([id]) => id === agentId)) {
      return `${p} is owned by ${owners.map(([, m]) => m.name).join(", ")}`;
    }
  }
  return undefined;
}

/**
 * Picks who should review a PR by `authorId`: a member with the review permission on a different GitHub
 * account (GitHub forbids approving your own PR), preferring a qa/review role, then the lead, then
 * whoever has the fewest open reviews.
 */
export function pickReviewer(board: Board, authorId: string): string | undefined {
  const team = board.project?.team;
  if (!team) return undefined;
  const author = team[authorId];
  const load = (id: string) => board.prs.filter((p) => p.reviewer === id && p.state !== "merged").length;
  const candidates = Object.entries(team)
    .filter(([id, m]) => id !== authorId && !m.operator && can(board, id, "review"))
    .filter(([, m]) => !author?.github || !m.github || m.github.toLowerCase() !== author.github.toLowerCase());
  const rank = ([id, m]: [string, TeamMember]) => (/\b(qa|review|test)/i.test(`${m.name} ${m.role ?? ""}`) ? 0 : id === board.lead ? 1 : 2);
  candidates.sort((a, b) => rank(a) - rank(b) || load(a[0]) - load(b[0]) || a[1].name.localeCompare(b[1].name));
  return candidates[0]?.[0];
}

/** Latest stage result for `stage` on `pr` that isn't stale, from someone allowed to give it. */
function stageOf(pr: BoardPr, stage: StageName, ok: (by: string) => boolean) {
  return [...pr.stages].reverse().find((x) => x.stage === stage && x.at >= pr.pushedAt && ok(x.by));
}

/**
 * What a PR still needs before it may merge, from the project's policy (default: one approval) plus task
 * dependencies. Every gate is listed; `ok` false ones are what it waits for.
 */
export function prGates(board: Pick<Board, "project" | "lead" | "tasks" | "prs">, pr: BoardPr): PrGate[] {
  const policy = board.project?.policy;
  const team = board.project?.team ?? {};
  const name = (id: string) => team[id]?.name ?? id.slice(0, 10);
  const stages: StageSpec[] = policy?.stages ?? [{ kind: "review", approvals: 1, from: "any" }];
  const gates: PrGate[] = [];
  for (const st of stages) {
    if (st.kind === "review") {
      const author = team[pr.author];
      // Each reviewer's latest verdict since the last push counts.
      const latest = new Map<string, BoardPr["reviews"][number]>();
      for (const r of pr.reviews) if (r.at >= pr.pushedAt && r.verdict !== "commented") latest.set(r.by, r);
      const blocked = [...latest].filter(([, r]) => r.verdict === "changes_requested").map(([by]) => name(by));
      const otherAccount = (by: string) => st.from === "any" || !author?.github || !team[by]?.github || team[by]!.github!.toLowerCase() !== author.github.toLowerCase();
      const approved = [...latest].filter(([by, r]) => r.verdict === "approved" && otherAccount(by));
      // With evidence required, an approval counts only with what was run, all of it passing.
      const proven = (r: BoardPr["reviews"][number]) => !st.evidence || (!!r.evidence?.length && r.evidence.every((e) => e.ok));
      const approvers = approved.filter(([, r]) => proven(r));
      const unproven = approved.filter(([, r]) => !proven(r)).map(([by]) => name(by));
      const need = Math.max(st.approvals, policy ? 0 : 1);
      if (blocked.length) gates.push({ gate: "review", ok: false, detail: `changes requested by ${blocked.join(", ")}`, who: pr.author });
      else gates.push({
        gate: "review", ok: approvers.length >= need,
        detail: approvers.length >= need
          ? `approved by ${approvers.map(([by]) => name(by)).join(", ") || "nobody needed"}`
          : `${need - approvers.length} more approval${need - approvers.length === 1 ? "" : "s"}${st.from === "other-account" ? " (another GitHub account)" : ""}${unproven.length ? `; ${unproven.join(", ")} approved without evidence (whisper_review with evidence: what you ran and how it went)` : st.evidence ? ", with evidence" : ""}`,
        who: pr.reviewer,
      });
    } else if (st.kind === "checks") {
      const r = stageOf(pr, "checks", () => true);
      gates.push({ gate: "checks", ok: !!r?.ok, detail: r ? (r.ok ? `checks green (${st.contexts.join(", ")})` : `checks failing: ${r.summary ?? st.contexts.join(", ")}`) : `checks ${st.contexts.join(", ")} not reported green yet (\`gh pr checks ${pr.number}\`, then whisper_stage)`, who: board.lead });
    } else if (st.kind === "qa") {
      const qaId = Object.keys(team).find((id) => team[id]!.name === st.by);
      const r = stageOf(pr, "qa", (by) => by === qaId);
      gates.push({ gate: "qa", ok: !!r?.ok, detail: r ? (r.ok ? `QA passed (${st.by})` : `QA failed: ${r.summary ?? ""}`) : `QA sign-off by ${st.by}`, who: r && !r.ok ? pr.author : qaId });
    } else if (st.kind === "human") {
      const touches = !st.paths?.length || !pr.files || pr.files.some((f) => st.paths!.some((g) => globMatch(g, f)));
      if (!touches) continue;
      const r = stageOf(pr, "human", (by) => !!team[by]?.operator && (!st.machines?.length || st.machines.includes(team[by]!.machine ?? "")));
      gates.push({ gate: "human", ok: !!r?.ok, detail: r ? (r.ok ? `approved by a human (${name(r.by)})` : `rejected by a human: ${r.summary ?? ""}`) : `a human's approval (\`/approve ${pr.number}\` in a TUI${st.machines?.length ? ` on ${st.machines.join(" or ")}` : ""})${st.paths?.length && !pr.files ? "; changed files unknown, so it is required" : ""}`, who: r && !r.ok ? pr.author : "human" });
    }
  }
  const lim = policy?.limits;
  if (lim?.maxFilesPerPR !== undefined && pr.files && pr.files.length > lim.maxFilesPerPR) gates.push({ gate: "size", ok: false, detail: `${pr.files.length} files changed (max ${lim.maxFilesPerPR}): split it`, who: pr.author });
  const lines = (pr.additions ?? 0) + (pr.deletions ?? 0);
  if (lim?.maxLinesPerPR !== undefined && lines > lim.maxLinesPerPR) gates.push({ gate: "size", ok: false, detail: `${lines} lines changed (max ${lim.maxLinesPerPR}): split it`, who: pr.author });
  const byTask = new Map(board.tasks.map((t) => [t.taskId, t]));
  for (const d of (pr.taskId && byTask.get(pr.taskId)?.dependsOn) || []) {
    const dp = board.prs.find((p) => p.taskId === d);
    if (!dp) gates.push({ gate: "dependency", ok: false, detail: `${d} has no PR yet` });
    else if (dp.state !== "merged") gates.push({ gate: "dependency", ok: false, detail: `#${dp.number} to merge first` });
  }
  return gates;
}

/**
 * Open PRs in the order they should merge: dependencies first (from their tasks' dependsOn). `ready`
 * means every policy gate passed and every dependency's PR merged; `waitingFor` says what else must happen.
 */
export function mergeQueue(board: Board): Array<{ pr: BoardPr; ready: boolean; waitingFor: string[]; gates: PrGate[] }> {
  const byTask = new Map(board.tasks.map((t) => [t.taskId, t]));
  const depth = (taskId: string | undefined, seen = new Set<string>()): number => {
    if (!taskId) return 1;
    if (seen.has(taskId)) return 0;
    seen.add(taskId);
    return 1 + Math.max(0, ...(byTask.get(taskId)?.dependsOn ?? []).map((d) => depth(d, seen)));
  };
  return board.prs
    .filter((p) => p.state !== "merged")
    .sort((a, b) => depth(a.taskId) - depth(b.taskId) || a.number - b.number)
    .map((pr) => {
      const gates = prGates(board, pr);
      const waitingFor = gates.filter((g) => !g.ok).map((g) => g.detail);
      return { pr, ready: waitingFor.length === 0, waitingFor, gates };
    });
}

/** True if two repo paths overlap: equal, or one is a directory prefix of the other. */
export function pathsOverlap(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/^\.?\/+/, "").replace(/\/+$/, "");
  const x = norm(a);
  const y = norm(b);
  if (x === "" || y === "" || x === "*" || y === "*") return true;
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

export function claimsConflict(a: Pick<ClaimBody, "paths" | "branch">, b: Pick<ClaimBody, "paths" | "branch">): boolean {
  if (a.branch && b.branch && a.branch === b.branch) return true;
  return a.paths.some((p) => b.paths.some((q) => pathsOverlap(p, q)));
}

const order = (a: { at: number; messageId: string }, b: { at: number; messageId: string }) =>
  a.at - b.at || (a.messageId < b.messageId ? -1 : 1);

/** Folds group history into a board. Pure: same messages in, same board out. */
export function foldBoard(group: GroupInfo, history: StoredMessage[], now = Date.now()): Board {
  const board: Board = { groupId: group.id, name: group.name, members: group.members, tasks: [], claims: [], superseded: [], prs: [], rejected: [], violations: [], activity: [], decisions: [], operatorKeys: {} };
  const decisions = new Map<string, BoardDecision>();
  const prs = new Map<number, BoardPr>();
  let owner: string | undefined;
  const reject = (s: StoredMessage, reason: string) => board.rejected.push({ by: s.message.from, at: s.message.ts, type: s.message.type, reason });
  const tasks = new Map<string, BoardTask>();
  const claims: BoardClaim[] = [];
  const released = new Map<string, string>(); // claimId -> releaser
  const msgs = [...history].sort((a, b) => a.message.ts - b.message.ts || (a.message.id < b.message.id ? -1 : 1));
  const act = (s: StoredMessage, summary: string) => board.activity.push({ at: s.message.ts, by: s.message.from, type: s.message.type, summary });

  for (const s of msgs) {
    const m = s.message;
    const body = (m.body ?? {}) as Record<string, unknown>;
    switch (m.type) {
      case CoordinationTypes.ProjectInfo: {
        if (typeof body.repo !== "string") break;
        // The first project.info fixes the owner; after that only the owner or the lead may change it.
        if (owner && m.from !== owner && m.from !== board.lead) {
          reject(s, "only the project owner or lead can change the project");
          break;
        }
        owner ??= m.from;
        const info = body as unknown as ProjectInfoBody;
        board.project = info;
        board.lead = typeof info.lead === "string" ? info.lead : owner;
        act(s, board.project.team ? `project: ${info.repo} (team of ${Object.keys(info.team ?? {}).length})` : `project: ${info.repo}`);
        break;
      }
      case MessageTypes.TaskRequest: {
        const b = body as unknown as TaskRequestBody & { assignee?: string };
        if (typeof b.taskId !== "string" || typeof b.title !== "string" || tasks.has(b.taskId)) break;
        if (!can(board, m.from, "create-task")) {
          reject(s, `not allowed to create tasks (${b.title})`);
          break;
        }
        tasks.set(b.taskId, {
          taskId: b.taskId, title: b.title, key: typeof b.key === "string" ? b.key : undefined, description: b.description, status: "open", assignee: b.assignee,
          createdBy: m.from, createdAt: m.ts, updatedAt: m.ts, branch: b.branch, files: b.files, priority: b.priority,
          dependsOn: Array.isArray(b.dependsOn) ? b.dependsOn.filter((d) => typeof d === "string") : undefined, notes: [],
        });
        act(s, `new task ${b.taskId}: ${b.title}`);
        break;
      }
      case MessageTypes.TaskUpdate: {
        const b = body as unknown as TaskUpdateBody;
        const t = tasks.get(b.taskId);
        if (!t) break;
        // Accepting an unassigned task takes it; otherwise only the assignee or creator moves it.
        if (b.status === "accepted" && !t.assignee) t.assignee = m.from;
        if (t.assignee && m.from !== t.assignee && m.from !== t.createdBy) break;
        t.status = b.status;
        t.updatedAt = m.ts;
        t.notes.push({ by: m.from, at: m.ts, status: b.status, note: b.note });
        act(s, `${b.taskId} → ${b.status}${b.note ? `: ${b.note}` : ""}`);
        break;
      }
      case MessageTypes.TaskResult: {
        const b = body as unknown as TaskResultBody;
        const t = tasks.get(b.taskId);
        if (!t) break;
        t.result = { ok: !!b.ok, summary: String(b.summary ?? ""), artifacts: b.artifacts };
        t.status = b.ok ? "done" : "failed";
        t.updatedAt = m.ts;
        act(s, `${b.taskId} ${b.ok ? "done" : "failed"}: ${b.summary}`);
        break;
      }
      case CoordinationTypes.TaskAssign: {
        const b = body as unknown as TaskAssignBody;
        const t = tasks.get(b.taskId);
        if (!t || typeof b.assignee !== "string") break;
        if (m.from !== t.createdBy && m.from !== board.lead) {
          reject(s, `only the task's creator or the lead can reassign ${b.taskId}`);
          break;
        }
        t.assignee = b.assignee;
        if (t.status !== "done") t.status = "open";
        t.updatedAt = m.ts;
        t.notes.push({ by: m.from, at: m.ts, status: "assigned", note: b.note });
        act(s, `${b.taskId} assigned${b.note ? `: ${b.note}` : ""}`);
        break;
      }
      case CoordinationTypes.PrOpened: {
        const b = body as unknown as PrOpenedBody;
        if (!Number.isInteger(b.number)) break;
        const prev = prs.get(b.number);
        if (prev && prev.author !== m.from && m.from !== board.lead) {
          reject(s, `only its author or the lead can re-announce #${b.number}`);
          break;
        }
        const files = Array.isArray(b.files) ? b.files.filter((f) => typeof f === "string").slice(0, 5000) : prev?.files;
        const num = (v: unknown, d?: number) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : d);
        prs.set(b.number, {
          ...(prev ?? { reviews: [], stages: [], openedAt: m.ts, state: "open" as const }),
          number: b.number, url: b.url ?? prev?.url, title: b.title ?? prev?.title, taskId: b.taskId ?? prev?.taskId,
          branch: b.branch ?? prev?.branch, author: prev?.author ?? m.from, reviewer: b.reviewer ?? prev?.reviewer, updatedAt: m.ts,
          files, additions: num(b.additions, prev?.additions), deletions: num(b.deletions, prev?.deletions),
          // A re-announcement means new commits: earlier reviews and stages no longer count.
          pushedAt: m.ts,
          ...(prev && prev.state !== "merged" ? { state: "open" as const } : {}),
        });
        act(s, `PR #${b.number} opened${b.taskId ? ` for ${b.taskId}` : ""}${b.title ? `: ${b.title}` : ""}`);
        break;
      }
      case CoordinationTypes.ReviewRequested: {
        const b = body as unknown as ReviewRequestedBody;
        const pr = prs.get(b.number);
        if (!pr || typeof b.reviewer !== "string") break;
        pr.reviewer = b.reviewer;
        pr.updatedAt = m.ts;
        act(s, `review of #${b.number} requested`);
        break;
      }
      case CoordinationTypes.ReviewResult: {
        const b = body as unknown as ReviewResultBody;
        const pr = prs.get(b.number);
        if (!pr || !["approved", "changes_requested", "commented"].includes(b.verdict)) break;
        if (m.from === pr.author && b.verdict !== "commented") {
          reject(s, `can't approve or block your own PR #${b.number}`);
          break;
        }
        if (b.verdict !== "commented" && !can(board, m.from, "review")) {
          reject(s, `not allowed to review #${b.number}`);
          break;
        }
        const evidence = Array.isArray(b.evidence)
          ? b.evidence
              .filter((e) => e && typeof e.command === "string" && typeof e.ok === "boolean")
              .slice(0, 10)
              .map((e) => ({ command: e.command.slice(0, 300), ok: e.ok, ...(typeof e.output === "string" ? { output: e.output.slice(-800) } : {}) }))
          : undefined;
        pr.reviews.push({ by: m.from, at: m.ts, verdict: b.verdict, summary: b.summary, ...(evidence?.length ? { evidence } : {}) });
        if (pr.state !== "merged" && b.verdict !== "commented") pr.state = b.verdict;
        pr.updatedAt = m.ts;
        act(s, `#${b.number} ${b.verdict.replace("_", " ")}${b.summary ? `: ${b.summary}` : ""}`);
        break;
      }
      case CoordinationTypes.PrMerged: {
        const b = body as unknown as PrMergedBody;
        const pr = prs.get(b.number);
        if (!pr) break;
        if (!can(board, m.from, "merge")) {
          reject(s, `not allowed to merge #${b.number}`);
          break;
        }
        if (pr.state !== "merged") {
          const open = prGates({ project: board.project, lead: board.lead, tasks: [...tasks.values()], prs: [...prs.values()] }, pr).filter((g) => !g.ok);
          if (open.length) board.violations.push({ by: m.from, at: m.ts, type: m.type, reason: `#${b.number} merged before: ${open.map((g) => g.detail).join("; ")}` });
        }
        Object.assign(pr, { state: "merged", mergedBy: m.from, mergedAt: m.ts, sha: b.sha, updatedAt: m.ts });
        act(s, `#${b.number} merged${b.sha ? ` (${b.sha.slice(0, 7)})` : ""}`);
        break;
      }
      case CoordinationTypes.StageResult: {
        const b = body as unknown as StageResultBody;
        const pr = prs.get(b.number);
        if (!pr || !["checks", "qa", "human"].includes(b.stage) || typeof b.ok !== "boolean") break;
        const team = board.project?.team ?? {};
        const who = team[m.from];
        if (b.stage === "human" && !who?.operator) {
          reject(s, `only a human at a TUI can pass the human stage of #${b.number}`);
          break;
        }
        if (b.stage === "qa") {
          const qa = board.project?.policy?.stages.find((x) => x.kind === "qa") as { by: string } | undefined;
          if (qa ? who?.name !== qa.by : !can(board, m.from, "review")) {
            reject(s, `only ${qa?.by ?? "a reviewer"} can sign off QA on #${b.number}`);
            break;
          }
        }
        if (b.stage === "checks" && board.project?.team && !who) {
          reject(s, `not on the team: can't report checks for #${b.number}`);
          break;
        }
        if (b.stage !== "human" && who?.operator) {
          reject(s, `operators only approve the human stage`);
          break;
        }
        let via: ConfirmMethod | undefined;
        let confirmation: Confirmation | undefined;
        const head = typeof b.head === "string" ? b.head.slice(0, 64) : undefined;
        if (b.stage === "human") {
          const c = checkHumanProof({ confirm: confirmMethods(board.project?.policy), keys: board.operatorKeys[m.from] ?? [], action: { kind: "stage", group: group.id, number: b.number, ok: b.ok, head }, proof: readProof(b.proof), oneclaw: board.project?.policy?.oneclaw });
          if (!c.ok) {
            reject(s, `#${b.number} human stage ignored: ${c.reason}`);
            break;
          }
          via = c.via;
          if (c.via !== "tui") confirmation = c.confirmation;
        }
        pr.stages.push({ stage: b.stage, by: m.from, at: m.ts, ok: b.ok, summary: typeof b.summary === "string" ? b.summary.slice(0, 500) : undefined, ...(head ? { head } : {}), ...(via ? { via } : {}), ...(confirmation ? { confirmation } : {}) });
        pr.updatedAt = m.ts;
        act(s, `#${b.number} ${b.stage} ${b.ok ? "passed" : "failed"}${b.summary ? `: ${b.summary}` : ""}`);
        break;
      }
      case CoordinationTypes.TaskReopen: {
        const b = body as unknown as TaskReopenBody;
        const t = tasks.get(b.taskId);
        if (!t) break;
        if (m.from !== t.createdBy && m.from !== board.lead && !board.project?.team?.[m.from]?.operator) {
          reject(s, `only the lead, the task's creator or a person can reopen ${b.taskId}`);
          break;
        }
        t.status = "open";
        t.result = undefined;
        t.updatedAt = m.ts;
        t.notes.push({ by: m.from, at: m.ts, status: "reopened", note: b.note });
        act(s, `${b.taskId} reopened${b.note ? `: ${b.note}` : ""}`);
        break;
      }
      case CoordinationTypes.DecisionAsk: {
        const b = body as unknown as DecisionAskBody;
        if (typeof b.decisionId !== "string" || typeof b.question !== "string" || decisions.has(b.decisionId)) break;
        if (board.project?.team && !board.project.team[m.from]) {
          reject(s, "not on the team: can't ask for decisions");
          break;
        }
        decisions.set(b.decisionId, {
          decisionId: b.decisionId, question: b.question.slice(0, 2000),
          ...(typeof b.context === "string" ? { context: b.context.slice(0, 4000) } : {}),
          ...(Array.isArray(b.options) ? { options: b.options.filter((x) => typeof x === "string").slice(0, 8).map((x) => x.slice(0, 300)) } : {}),
          ...(typeof b.taskId === "string" ? { taskId: b.taskId } : {}),
          ...(Number.isInteger(b.pr) ? { pr: b.pr } : {}),
          askedBy: m.from, askedAt: m.ts,
        });
        act(s, `asks a person (${b.decisionId}): ${b.question.slice(0, 120)}`);
        break;
      }
      case CoordinationTypes.OperatorKey: {
        const b = body as unknown as OperatorKeyBody;
        const key = readPasskeyKey(b?.key);
        if (!key) break;
        if (!board.project?.team?.[m.from]?.operator) {
          reject(s, "only a person's operator identity registers passkeys");
          break;
        }
        const mine = (board.operatorKeys[m.from] ??= []);
        if (mine.some((k) => k.credentialId === key.credentialId)) break;
        // The first key is taken on trust (and shown to everyone); every later one is signed by an earlier one.
        if (mine.length) {
          const c = checkHumanProof({ confirm: ["passkey"], keys: mine, action: { kind: "addkey", group: group.id, credentialId: key.credentialId, publicKey: key.publicKey }, proof: readProof(b.proof) });
          if (!c.ok) {
            reject(s, `passkey not added: ${c.reason} (a new passkey must be confirmed with one already registered)`);
            break;
          }
        }
        mine.push(key);
        act(s, `registered a passkey${key.label ? ` (${key.label.slice(0, 60)})` : ""}: ${key.credentialId.slice(0, 12)}`);
        break;
      }
      case CoordinationTypes.DecisionAnswer: {
        const b = body as unknown as DecisionAnswerBody;
        const d = decisions.get(b.decisionId);
        if (!d || typeof b.answer !== "string" || !b.answer.trim()) break;
        const team = board.project?.team ?? {};
        const hasOperators = Object.values(team).some((x) => x.operator);
        // People decide. Without a person on the team (no TUI operators), the lead does.
        if (hasOperators ? !team[m.from]?.operator : board.project?.team && m.from !== board.lead) {
          reject(s, `only a person at a TUI can decide ${b.decisionId}`);
          break;
        }
        const answer = b.answer.slice(0, 2000);
        let answeredVia: ConfirmMethod | undefined;
        let confirmation: Confirmation | undefined;
        if (hasOperators) {
          const c = checkHumanProof({ confirm: confirmMethods(board.project?.policy), keys: board.operatorKeys[m.from] ?? [], action: { kind: "decide", group: group.id, decisionId: b.decisionId, answer }, proof: readProof(b.proof), oneclaw: board.project?.policy?.oneclaw });
          if (!c.ok) {
            reject(s, `answer to ${b.decisionId} ignored: ${c.reason}`);
            break;
          }
          answeredVia = c.via;
          if (c.via !== "tui") confirmation = c.confirmation;
        }
        Object.assign(d, { answer, option: Number.isInteger(b.option) ? b.option : undefined, answeredBy: m.from, answeredAt: m.ts, ...(answeredVia ? { answeredVia } : {}), ...(confirmation ? { confirmation } : {}) });
        act(s, `decided ${b.decisionId}: ${b.answer.slice(0, 120)}`);
        break;
      }
      case CoordinationTypes.Claim: {
        const b = body as unknown as ClaimBody;
        if (typeof b.claimId !== "string" || !Array.isArray(b.paths)) break;
        const refusal = claimRefusal(board, m.from, b.paths);
        if (refusal) {
          reject(s, `claim refused: ${refusal}`);
          break;
        }
        claims.push({ ...b, paths: b.paths.filter((p) => typeof p === "string"), by: m.from, at: m.ts, messageId: m.id });
        act(s, `claimed ${[...b.paths, ...(b.branch ? [`branch:${b.branch}`] : [])].join(", ")}`);
        break;
      }
      case CoordinationTypes.Release: {
        const b = body as unknown as ReleaseBody;
        for (const id of Array.isArray(b.claimIds) ? b.claimIds : []) released.set(id, m.from);
        act(s, `released ${(b.claimIds ?? []).length} claim(s)`);
        break;
      }
      default:
        if (m.type === MessageTypes.Text) act(s, String((body as { text?: string }).text ?? "").slice(0, 120));
    }
  }

  // Only the claimant can release a claim. Resolve races in a deterministic order.
  const live = claims
    .filter((c) => released.get(c.claimId) !== c.by)
    .filter((c) => !c.expiresAt || c.expiresAt > now)
    .sort(order);
  for (const c of live) {
    const winner = board.claims.find((w) => w.by !== c.by && claimsConflict(w, c));
    if (winner) board.superseded.push({ ...c, supersededBy: winner.claimId });
    else board.claims.push(c);
  }
  board.tasks = [...tasks.values()].sort((a, b) => a.createdAt - b.createdAt);
  for (const t of board.tasks) {
    const open = (t.dependsOn ?? []).filter((d) => tasks.get(d)?.status !== "done");
    if (open.length) t.blockedBy = open;
  }
  board.prs = [...prs.values()].sort((a, b) => a.number - b.number);
  board.decisions = [...decisions.values()].sort((a, b) => a.askedAt - b.askedAt);
  board.activity = board.activity.slice(-50);
  return board;
}

const newId = (prefix: string) => `${prefix}-${toB64u(randomBytes(4))}`;

/** Things an agent may want to wake up for (see Coordinator.waitFor). */
export type WaitEventKind =
  | "task_assigned"
  | "task_unblocked"
  | "review_requested"
  | "review_result"
  | "stage_needed"
  | "pr_merged"
  | "mention"
  | "claim_conflict"
  | "decision_answered"
  | "dm"
  | "message";
export const WAIT_EVENT_KINDS: readonly WaitEventKind[] = [
  "task_assigned", "task_unblocked", "review_requested", "review_result", "stage_needed", "pr_merged", "mention", "claim_conflict", "decision_answered", "dm", "message",
];
/** What waitFor watches when no kinds are given: everything that usually needs action. */
export const DEFAULT_WAIT_KINDS: readonly WaitEventKind[] = WAIT_EVENT_KINDS.filter((k) => k !== "message");

export interface WaitEvent {
  kind: WaitEventKind;
  at: number;
  from: string;
  groupId?: string;
  messageId: string;
  summary: string;
  taskId?: string;
  pr?: number;
}

/** The team section as written by people: member names instead of agent ids. */
export interface TeamByName {
  lead?: string;
  members: Record<string, Omit<TeamMember, "name"> & { name?: string }>;
}

/** A team's board key: "owner/name", or "owner/name#board" when team.yml names a board. */
export function boardKey(slug: string, board?: string): string {
  return board ? `${slug}#${board}` : slug;
}

/** The generation of a project group named key or key@n (--fresh opens the next one); -1 if it isn't one. */
export function boardGeneration(groupName: string, key: string): number {
  if (groupName.toLowerCase() === key.toLowerCase()) return 1;
  const m = /^(.*)@(\d+)$/.exec(groupName);
  return m && m[1]!.toLowerCase() === key.toLowerCase() ? Number(m[2]) : -1;
}

export class Coordinator {
  constructor(readonly agent: WhisperAgent) {}

  private async group(ref: string): Promise<GroupInfo> {
    const g = (await this.agent.group(ref)) ?? (await this.agent.groups()).find((x) => x.name === ref);
    if (!g) {
      // A board key (owner/name or owner/name#board): the newest generation (whisper up --fresh opens the next).
      const gens = (await this.agent.groups()).map((x) => [x, boardGeneration(x.name, ref)] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
      if (gens.length) return gens[0]![0];
      const byRepo = [];
      for (const x of await this.agent.groups()) if ((await this.board(x.id)).project?.repo === ref) byRepo.push(x);
      if (byRepo.length === 1) return byRepo[0]!;
      throw new WhisperError("UNKNOWN_GROUP", `unknown project "${ref}"`);
    }
    return g;
  }

  /** Resolves "me", an agent id, alias or name to an agent id. */
  async resolve(ref: string): Promise<string> {
    if ([this.agent.id, this.agent.identity.name, "me", "self"].includes(ref)) return this.agent.id;
    if (ref.startsWith("agt_")) return ref;
    const c = await this.agent.resolveContact(ref).catch(() => null);
    if (!c) throw new WhisperError("UNKNOWN_CONTACT", `unknown agent "${ref}"`);
    return c.card.id;
  }

  private async teamById(t: TeamByName): Promise<{ team: Record<string, TeamMember>; lead?: string }> {
    const team: Record<string, TeamMember> = {};
    for (const [name, m] of Object.entries(t.members)) {
      for (const p of m.can ?? []) if (!PERMISSIONS.includes(p)) throw new WhisperError("MALFORMED", `unknown permission "${p}" for ${name}`);
      team[await this.resolve(name)] = { ...m, name: m.name ?? name };
    }
    return { team, lead: t.lead ? await this.resolve(t.lead) : undefined };
  }

  /** Creates a project group for a repo and invites collaborators. Pass a team to enforce roles. */
  /** Opens a project board. `name`: the group's name (default the repo; whisper up uses its board key, e.g. "owner/name#demo@2"). */
  async openProject(o: { repo: string; name?: string; members: string[]; description?: string; defaultBranch?: string; conventions?: string; team?: TeamByName; policy?: TeamPolicy }): Promise<Board> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(o.repo)) throw new WhisperError("MALFORMED", 'repo must look like "owner/name"');
    const t = o.team ? await this.teamById(o.team) : undefined;
    const g = await this.agent.createGroup(o.name ?? o.repo, o.members);
    await this.agent.sendGroup<ProjectInfoBody>(g.id, CoordinationTypes.ProjectInfo, {
      repo: o.repo, description: o.description, defaultBranch: o.defaultBranch ?? "main",
      conventions: o.conventions ?? "One branch per task (task/<taskId>). Claim files before editing. Open a PR and post a task.result with its URL.",
      ...(t ? { team: t.team, lead: t.lead ?? this.agent.id } : {}),
      ...(o.policy ? { policy: o.policy } : {}),
    });
    return this.board(g.id);
  }

  /** Replaces the project's team (owner or lead only). */
  async setTeam(projectRef: string, team: TeamByName) {
    const g = await this.group(projectRef);
    const b = await this.board(g.id);
    if (!b.project) throw new WhisperError("MALFORMED", "not a project");
    const t = await this.teamById(team);
    await this.agent.sendGroup<ProjectInfoBody>(g.id, CoordinationTypes.ProjectInfo, { ...b.project, team: t.team, lead: t.lead ?? b.lead });
  }

  async board(projectRef: string): Promise<Board> {
    const g = (await this.agent.group(projectRef)) ?? (await this.group(projectRef));
    const history = await this.agent.messages({ conversation: `group:${g.id}` });
    return foldBoard(g, history);
  }

  async createTask(projectRef: string, t: { title: string; key?: string; description?: string; assignee?: string; files?: string[]; branch?: string; priority?: TaskRequestBody["priority"]; dependsOn?: string[] }) {
    const g = await this.group(projectRef);
    const board = await this.board(g.id);
    if (!can(board, this.agent.id, "create-task")) throw new WhisperError("NOT_AN_ADMIN", "your role can't create tasks; ask the lead");
    for (const d of t.dependsOn ?? []) if (!board.tasks.some((x) => x.taskId === d)) throw new WhisperError("MALFORMED", `unknown task ${d} in dependsOn`);
    const taskId = newId("T");
    const assignee = t.assignee ? await this.resolve(t.assignee) : undefined;
    const assigneeName = assignee ? board.project?.team?.[assignee]?.name : undefined;
    const branch = t.branch ?? (assigneeName || !board.project?.policy?.branches.name ? branchFor(board.project?.policy, assigneeName ?? "agent", taskId) : undefined);
    await this.agent.sendGroup(g.id, MessageTypes.TaskRequest, { taskId, title: t.title, ...(t.key ? { key: t.key } : {}), description: t.description, files: t.files, branch, priority: t.priority, assignee, dependsOn: t.dependsOn?.length ? t.dependsOn : undefined } satisfies TaskRequestBody, { thread: taskId });
    return { taskId, branch };
  }

  /** Gives a task to someone else (its creator or the lead). */
  async assignTask(projectRef: string, taskId: string, assignee: string, note?: string) {
    const g = await this.group(projectRef);
    const board = await this.board(g.id);
    const task = board.tasks.find((t) => t.taskId === taskId);
    if (!task) throw new WhisperError("MALFORMED", `unknown task ${taskId}`);
    if (task.createdBy !== this.agent.id && board.lead !== this.agent.id) throw new WhisperError("NOT_AN_ADMIN", "only the task's creator or the lead can reassign it");
    await this.agent.sendGroup<TaskAssignBody>(g.id, CoordinationTypes.TaskAssign, { taskId, assignee: await this.resolve(assignee), note }, { thread: taskId });
  }

  async updateTask(projectRef: string, taskId: string, status: TaskStatus, note?: string) {
    const g = await this.group(projectRef);
    const board = await this.board(g.id);
    const task = board.tasks.find((t) => t.taskId === taskId);
    if (!task) throw new WhisperError("MALFORMED", `unknown task ${taskId}`);
    if (task.assignee && task.assignee !== this.agent.id && task.createdBy !== this.agent.id) {
      throw new WhisperError("NOT_AN_ADMIN", `task ${taskId} is assigned to someone else`);
    }
    await this.agent.sendGroup<TaskUpdateBody>(g.id, MessageTypes.TaskUpdate, { taskId, status, note }, { thread: taskId });
  }

  /**
   * Opens a finished task again, and with `dependents` every task that depends on it (transitively),
   * so a piece of work can be redone. Lead, the task's creator, or a person at a TUI. `ref` is a task id or key.
   */
  async reopenTask(projectRef: string, ref: string, o: { note?: string; dependents?: boolean } = {}): Promise<string[]> {
    const g = await this.group(projectRef);
    const board = await this.board(g.id);
    const task = board.tasks.find((t) => t.taskId === ref || t.key === ref) ?? board.tasks.find((t) => t.title === ref);
    if (!task) throw new WhisperError("MALFORMED", `unknown task ${ref}`);
    const me = this.agent.id;
    if (task.createdBy !== me && board.lead !== me && !board.project?.team?.[me]?.operator) throw new WhisperError("NOT_AN_ADMIN", "only the lead, the task's creator or a person can reopen it");
    const ids = [task.taskId];
    if (o.dependents) {
      for (let i = 0; i < ids.length; i++) for (const t of board.tasks) if (t.dependsOn?.includes(ids[i]!) && !ids.includes(t.taskId)) ids.push(t.taskId);
    }
    for (const id of ids) await this.agent.sendGroup<TaskReopenBody>(g.id, CoordinationTypes.TaskReopen, { taskId: id, note: o.note }, { thread: id });
    return ids;
  }

  /** Asks a person to decide something (the spec is silent or ambiguous). Returns the decision id. */
  async ask(projectRef: string, q: { question: string; context?: string; options?: string[]; taskId?: string; pr?: number }): Promise<string> {
    const g = await this.group(projectRef);
    const decisionId = newId("D");
    await this.agent.sendGroup<DecisionAskBody>(g.id, CoordinationTypes.DecisionAsk, { decisionId, ...q }, q.taskId ? { thread: q.taskId } : {});
    return decisionId;
  }

  /** Decides an open question (a person at a TUI). `ref` is the decision id or its number on the board (1 = oldest). */
  async decide(projectRef: string, ref: string, answer: string, o: { proof?: ProofProvider } = {}): Promise<BoardDecision> {
    const g = await this.group(projectRef);
    const board = await this.board(g.id);
    const d = board.decisions.find((x) => x.decisionId === ref) ?? (/^\d+$/.test(ref) ? board.decisions[Number(ref) - 1] : undefined);
    if (!d) throw new WhisperError("MALFORMED", `no decision ${ref}`);
    const team = board.project?.team ?? {};
    const me = this.agent.id;
    if (Object.values(team).some((x) => x.operator) ? !team[me]?.operator : board.project?.team && me !== board.lead) throw new WhisperError("NOT_AN_ADMIN", "only a person at a TUI decides");
    // "b" (or "2") picks an option; anything else is the answer in words.
    let option: number | undefined;
    const pick = /^\s*([a-h]|[1-8])\s*[).:]?\s*$/i.exec(answer);
    if (pick && d.options?.length) {
      const i = /\d/.test(pick[1]!) ? Number(pick[1]) - 1 : pick[1]!.toLowerCase().charCodeAt(0) - 97;
      if (d.options[i] !== undefined) option = i;
    }
    const text = (option !== undefined ? d.options![option]! : answer.trim()).slice(0, 2000);
    if (d.answer) throw new WhisperError("MALFORMED", `${d.decisionId} is already decided: ${d.answer}`);
    const proof = await o.proof?.({ kind: "decide", group: g.id, decisionId: d.decisionId, answer: text }, { board, decision: d });
    await this.agent.sendGroup<DecisionAnswerBody>(g.id, CoordinationTypes.DecisionAnswer, { decisionId: d.decisionId, answer: text, ...(option !== undefined ? { option } : {}), ...(proof ? { proof } : {}) }, d.taskId ? { thread: d.taskId } : {});
    return { ...d, answer: text, option, answeredBy: me, answeredAt: Date.now() };
  }

  /** Registers one of this operator's passkeys on the board. After the first, `proof` must come from an earlier key. */
  async addPasskey(projectRef: string, key: PasskeyKey, o: { proof?: ProofProvider } = {}) {
    const g = await this.group(projectRef);
    const board = await this.board(g.id);
    if (!board.project?.team?.[this.agent.id]?.operator) throw new WhisperError("NOT_AN_ADMIN", "only a person's operator identity registers passkeys");
    if ((board.operatorKeys[this.agent.id] ?? []).some((k) => k.credentialId === key.credentialId)) return;
    const proof = (board.operatorKeys[this.agent.id] ?? []).length ? await o.proof?.({ kind: "addkey", group: g.id, credentialId: key.credentialId, publicKey: key.publicKey }, { board }) : undefined;
    await this.agent.sendGroup<OperatorKeyBody>(g.id, CoordinationTypes.OperatorKey, { key, ...(proof ? { proof } : {}) });
  }

  async completeTask(projectRef: string, taskId: string, r: { ok: boolean; summary: string; artifacts?: TaskArtifact[] }) {
    const g = await this.group(projectRef);
    await this.agent.sendGroup<TaskResultBody>(g.id, MessageTypes.TaskResult, { taskId, ...r }, { thread: taskId });
    // Finishing a task releases the claims made for it.
    const mine = (await this.board(g.id)).claims.filter((c) => c.by === this.agent.id && c.taskId === taskId);
    if (mine.length) await this.release(g.id, mine.map((c) => c.claimId));
  }

  /**
   * Claims files or a branch. Refuses if another agent holds an overlapping claim
   * (unless force). Claims sent at the same moment are settled by foldBoard: earliest wins.
   */
  async claim(projectRef: string, c: { paths: string[]; branch?: string; taskId?: string; note?: string; ttlMs?: number; force?: boolean }) {
    const g = await this.group(projectRef);
    const before = await this.board(g.id);
    const refusal = claimRefusal(before, this.agent.id, c.paths);
    if (refusal) throw new WhisperError("NOT_AN_ADMIN", `${refusal}: ask them to make the change, or the lead to change ownership`);
    const conflicts = before.claims.filter((x) => x.by !== this.agent.id && claimsConflict(x, { paths: c.paths, branch: c.branch }));
    if (conflicts.length && !c.force) return { claimed: false as const, conflicts };
    const claimId = newId("C");
    await this.agent.sendGroup<ClaimBody>(g.id, CoordinationTypes.Claim, {
      claimId, paths: c.paths, branch: c.branch, taskId: c.taskId, note: c.note,
      expiresAt: Date.now() + (c.ttlMs ?? 4 * 3600_000),
    });
    return { claimed: true as const, claimId, conflicts };
  }

  async release(projectRef: string, claimIds?: string[]) {
    const g = await this.group(projectRef);
    const ids = claimIds ?? (await this.board(g.id)).claims.filter((c) => c.by === this.agent.id).map((c) => c.claimId);
    if (ids.length) await this.agent.sendGroup<ReleaseBody>(g.id, CoordinationTypes.Release, { claimIds: ids });
    return ids;
  }

  // ---------------------------------------------------------------- pull requests

  /** Announces a PR. Without a reviewer, one is picked from the team (different GitHub account). */
  async prOpened(projectRef: string, pr: { number: number; url?: string; title?: string; taskId?: string; branch?: string; reviewer?: string; files?: string[]; additions?: number; deletions?: number }) {
    const g = await this.group(projectRef);
    const board = await this.board(g.id);
    const reviewer = pr.reviewer ? await this.resolve(pr.reviewer) : pickReviewer(board, this.agent.id);
    await this.agent.sendGroup<PrOpenedBody>(g.id, CoordinationTypes.PrOpened, { ...pr, reviewer }, pr.taskId ? { thread: pr.taskId } : {});
    return { reviewer, reviewerName: reviewer ? (board.project?.team?.[reviewer]?.name ?? board.members.find((m) => m.id === reviewer)?.name) : undefined };
  }

  async requestReview(projectRef: string, number: number, reviewer: string) {
    const g = await this.group(projectRef);
    await this.agent.sendGroup<ReviewRequestedBody>(g.id, CoordinationTypes.ReviewRequested, { number, reviewer: await this.resolve(reviewer) });
  }

  async review(projectRef: string, number: number, verdict: ReviewVerdict, summary?: string, evidence?: ReviewEvidence[]) {
    const g = await this.group(projectRef);
    const board = await this.board(g.id);
    const pr = board.prs.find((p) => p.number === number);
    if (!pr) throw new WhisperError("MALFORMED", `PR #${number} isn't on the board (announce it with prOpened first)`);
    if (pr.author === this.agent.id && verdict !== "commented") throw new WhisperError("NOT_AN_ADMIN", "you can't approve or block your own PR");
    if (verdict !== "commented" && !can(board, this.agent.id, "review")) throw new WhisperError("NOT_AN_ADMIN", "your role can't review; comment instead");
    await this.agent.sendGroup<ReviewResultBody>(g.id, CoordinationTypes.ReviewResult, { number, verdict, summary, ...(evidence?.length ? { evidence } : {}) }, pr.taskId ? { thread: pr.taskId } : {});
  }

  /** Reports a policy stage for a PR: checks (anyone on the team), qa (the named QA agent), human (operators). */
  async stageResult(projectRef: string, number: number, stage: StageName, ok: boolean, summary?: string, o: { head?: string; proof?: ProofProvider } = {}) {
    const g = await this.group(projectRef);
    const board = await this.board(g.id);
    const pr = board.prs.find((p) => p.number === number);
    if (!pr) throw new WhisperError("MALFORMED", `PR #${number} isn't on the board`);
    const me = board.project?.team?.[this.agent.id];
    if (stage === "human" && !me?.operator) throw new WhisperError("NOT_AN_ADMIN", "only a human at a TUI can pass the human stage");
    if (stage !== "human" && me?.operator) throw new WhisperError("NOT_AN_ADMIN", "operators only approve the human stage");
    if (stage === "qa") {
      const qa = board.project?.policy?.stages.find((x) => x.kind === "qa") as { by: string } | undefined;
      if (qa && me?.name !== qa.by) throw new WhisperError("NOT_AN_ADMIN", `only ${qa.by} signs off QA`);
    }
    const proof = stage === "human" ? await o.proof?.({ kind: "stage", group: g.id, number, ok, head: o.head }, { board, pr }) : undefined;
    await this.agent.sendGroup<StageResultBody>(g.id, CoordinationTypes.StageResult, { number, stage, ok, summary, ...(o.head ? { head: o.head } : {}), ...(proof ? { proof } : {}) }, pr.taskId ? { thread: pr.taskId } : {});
    return prGates(await this.board(g.id), (await this.board(g.id)).prs.find((p) => p.number === number)!);
  }

  /** Changes project settings (owner or lead): currently the policy. */
  async setPolicy(projectRef: string, policy: TeamPolicy | undefined) {
    const g = await this.group(projectRef);
    const b = await this.board(g.id);
    if (!b.project) throw new WhisperError("MALFORMED", "not a project");
    await this.agent.sendGroup<ProjectInfoBody>(g.id, CoordinationTypes.ProjectInfo, { ...b.project, policy });
  }

  async prMerged(projectRef: string, number: number, sha?: string) {
    const g = await this.group(projectRef);
    const board = await this.board(g.id);
    if (!can(board, this.agent.id, "merge")) throw new WhisperError("NOT_AN_ADMIN", "your role can't merge; ask the lead");
    if (!board.prs.some((p) => p.number === number)) throw new WhisperError("MALFORMED", `PR #${number} isn't on the board`);
    await this.agent.sendGroup<PrMergedBody>(g.id, CoordinationTypes.PrMerged, { number, sha });
  }

  // ---------------------------------------------------------------- waiting for events

  /** The events for this agent in messages received after `since` (ms). */
  async events(since: number, o: { project?: string; kinds?: readonly WaitEventKind[] } = {}): Promise<WaitEvent[]> {
    const kinds = new Set(o.kinds?.length ? o.kinds : DEFAULT_WAIT_KINDS);
    const me = this.agent.id;
    const groupFilter = o.project ? (await this.group(o.project)).id : undefined;
    const fresh = (await this.agent.messages({ since, direction: "in" })).filter((s) => s.receivedAt > since && s.message.from !== me);
    if (!fresh.length) return [];
    const boards = new Map<string, Board>();
    const boardOf = async (gid: string) => {
      if (!boards.has(gid)) boards.set(gid, await this.board(gid));
      return boards.get(gid)!;
    };
    const out: WaitEvent[] = [];
    for (const s of fresh.sort((a, b) => a.receivedAt - b.receivedAt)) {
      const m = s.message;
      const body = (m.body ?? {}) as Record<string, unknown>;
      const base = { at: s.receivedAt, from: m.from, messageId: m.id };
      if (s.conversation.startsWith("dm:")) {
        if (kinds.has("dm") && !m.type.startsWith("sys.")) out.push({ ...base, kind: "dm", summary: m.type === MessageTypes.Text ? String(body.text ?? "").slice(0, 200) : m.type });
        continue;
      }
      const gid = s.conversation.slice("group:".length);
      if (groupFilter && gid !== groupFilter) continue;
      const board = await boardOf(gid);
      const ev = { ...base, groupId: gid };
      const push = (kind: WaitEventKind, summary: string, extra: Partial<WaitEvent> = {}) => kinds.has(kind) && out.push({ ...ev, kind, summary, ...extra });
      const myNames = new Set([this.agent.identity.name, board.project?.team?.[me]?.name].filter(Boolean).map((n) => n!.toLowerCase()));
      let matched = false;
      const hit = (kind: WaitEventKind, summary: string, extra?: Partial<WaitEvent>) => {
        if (kinds.has(kind)) matched = true;
        push(kind, summary, extra);
      };
      switch (m.type) {
        case MessageTypes.TaskRequest:
          if (body.assignee === me) hit("task_assigned", `new task ${String(body.taskId)}: ${String(body.title)}`, { taskId: String(body.taskId) });
          break;
        case CoordinationTypes.TaskAssign:
          if (body.assignee === me) hit("task_assigned", `${String(body.taskId)} is now yours${body.note ? `: ${String(body.note)}` : ""}`, { taskId: String(body.taskId) });
          break;
        case MessageTypes.TaskResult: {
          for (const t of board.tasks) {
            if (t.assignee === me && t.dependsOn?.includes(String(body.taskId)) && !t.blockedBy?.length && t.status !== "done") {
              hit("task_unblocked", `${t.taskId} (${t.title}) is unblocked: ${String(body.taskId)} is done`, { taskId: t.taskId });
            }
          }
          break;
        }
        case CoordinationTypes.PrOpened:
        case CoordinationTypes.ReviewRequested:
          if (body.reviewer === me) {
            const pr = board.prs.find((p) => p.number === body.number);
            hit("review_requested", `please review PR #${String(body.number)}${pr?.title ? ` (${pr.title})` : ""}${pr?.url ? ` ${pr.url}` : ""}`, { pr: Number(body.number), taskId: pr?.taskId });
          }
          break;
        case CoordinationTypes.ReviewResult:
        case CoordinationTypes.StageResult: {
          const pr = board.prs.find((p) => p.number === body.number);
          if (!pr) break;
          const what = m.type === CoordinationTypes.ReviewResult ? String(body.verdict).replace("_", " ") : `${String(body.stage)} ${body.ok ? "passed" : "failed"}`;
          if (pr.author === me) hit("review_result", `#${String(body.number)} ${what}${body.summary ? `: ${String(body.summary)}` : ""}`, { pr: pr.number, taskId: pr.taskId });
          break;
        }
        case CoordinationTypes.TaskReopen: {
          const t = board.tasks.find((x) => x.taskId === body.taskId);
          if (t?.assignee === me) hit("task_assigned", `${t.taskId} (${t.title}) was reopened${body.note ? `: ${String(body.note)}` : ""}: do it again`, { taskId: t.taskId });
          break;
        }
        case CoordinationTypes.DecisionAnswer: {
          const d = board.decisions.find((x) => x.decisionId === body.decisionId);
          if (d) hit("decision_answered", `decided ${d.decisionId} ("${d.question.slice(0, 100)}"): ${String(body.answer)}${d.askedBy === me ? " (you asked)" : ""}`, d.taskId ? { taskId: d.taskId } : {});
          break;
        }
        case CoordinationTypes.PrMerged:
          hit("pr_merged", `#${String(body.number)} merged`, { pr: Number(body.number) });
          break;
        case CoordinationTypes.Claim: {
          const mine = board.claims.filter((c) => c.by === me);
          const paths = Array.isArray(body.paths) ? (body.paths as string[]) : [];
          if (mine.some((c) => claimsConflict(c, { paths, branch: body.branch as string | undefined }))) hit("claim_conflict", `claim on ${paths.join(", ")} overlaps yours`);
          break;
        }
        case MessageTypes.Text: {
          const text = String(body.text ?? "");
          const mentioned = [...text.matchAll(/@([\w.-]+)/g)].some((x) => myNames.has(x[1]!.toLowerCase()) || x[1] === me);
          if (mentioned) hit("mention", text.slice(0, 200));
          break;
        }
      }
      // After a review or stage, the next gate may be this agent's (QA, or the lead reporting checks).
      if ([CoordinationTypes.ReviewResult, CoordinationTypes.StageResult, CoordinationTypes.PrOpened].includes(m.type as never)) {
        const pr = board.prs.find((p) => p.number === body.number);
        const next = pr && pr.state !== "merged" ? prGates(board, pr).find((g) => !g.ok) : undefined;
        if (next && next.who === me && pr!.author !== me && (next.gate === "qa" || next.gate === "checks")) hit("stage_needed", `#${pr!.number} needs ${next.gate === "qa" ? "your QA sign-off" : "its GitHub checks reported"}: ${next.detail}`, { pr: pr!.number, taskId: pr!.taskId });
      }
      if (!matched && kinds.has("message") && !m.type.startsWith("sys.")) push("message", m.type === MessageTypes.Text ? String(body.text ?? "").slice(0, 200) : m.type);
    }
    return out;
  }

  /**
   * Waits until something relevant happens (see WaitEventKind) and returns it, so agents don't poll.
   * Looks at messages received after `since` first, so nothing between two calls is missed. Returns
   * `cursor`: pass it as `since` next time.
   */
  async waitFor(o: { since: number; project?: string; kinds?: readonly WaitEventKind[]; timeoutMs?: number }): Promise<{ events: WaitEvent[]; cursor: number }> {
    const started = Date.now();
    const now = await this.events(o.since, o);
    if (now.length) return { events: now, cursor: Math.max(...now.map((e) => e.at)) };
    return new Promise((resolve) => {
      let done = false;
      const finish = (events: WaitEvent[]) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        off();
        resolve({ events, cursor: events.length ? Math.max(...events.map((e) => e.at)) : Math.max(o.since, started) });
      };
      const timer = setTimeout(() => finish([]), o.timeoutMs ?? 60_000);
      const off = this.agent.on("message", () => {
        // Let the message land in the store first.
        setTimeout(() => void this.events(o.since, o).then((evs) => evs.length && finish(evs)).catch(() => {}), 20);
      });
    });
  }
}
