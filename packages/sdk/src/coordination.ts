import { randomBytes, toB64u, WhisperError } from "@1claw/whisper-core";
import type { GroupInfo, StoredMessage, WhisperAgent } from "./agent.js";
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
  reviews: Array<{ by: string; at: number; verdict: ReviewVerdict; summary?: string }>;
  openedAt: number;
  updatedAt: number;
  mergedBy?: string;
  mergedAt?: number;
  sha?: string;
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
  activity: Array<{ at: number; by: string; type: string; summary: string }>;
}

/** Whether `agentId` may do `perm` on this board. Without a team, everyone may do everything. */
export function can(board: Pick<Board, "project" | "lead">, agentId: string, perm: Permission): boolean {
  const team = board.project?.team;
  if (!team) return true;
  if (agentId === board.lead) return true;
  const m = team[agentId];
  if (!m) return false;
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
    .filter(([id, m]) => id !== authorId && can(board, id, "review"))
    .filter(([, m]) => !author?.github || !m.github || m.github.toLowerCase() !== author.github.toLowerCase());
  const rank = ([id, m]: [string, TeamMember]) => (/\b(qa|review|test)/i.test(`${m.name} ${m.role ?? ""}`) ? 0 : id === board.lead ? 1 : 2);
  candidates.sort((a, b) => rank(a) - rank(b) || load(a[0]) - load(b[0]) || a[1].name.localeCompare(b[1].name));
  return candidates[0]?.[0];
}

/**
 * Open PRs in the order they should merge: dependencies first (from their tasks' dependsOn). `ready`
 * means approved with every dependency's PR merged; `waitingFor` says what else must happen.
 */
export function mergeQueue(board: Board): Array<{ pr: BoardPr; ready: boolean; waitingFor: string[] }> {
  const byTask = new Map(board.tasks.map((t) => [t.taskId, t]));
  const prOfTask = new Map<string, BoardPr>();
  for (const p of board.prs) if (p.taskId) prOfTask.set(p.taskId, p);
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
      const waitingFor: string[] = [];
      if (pr.state !== "approved") waitingFor.push(pr.state === "changes_requested" ? "changes requested" : "approval");
      for (const d of (pr.taskId && byTask.get(pr.taskId)?.dependsOn) || []) {
        const dp = prOfTask.get(d);
        if (!dp) waitingFor.push(`${d} has no PR yet`);
        else if (dp.state !== "merged") waitingFor.push(`#${dp.number} to merge first`);
      }
      return { pr, ready: waitingFor.length === 0, waitingFor };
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
  const board: Board = { groupId: group.id, name: group.name, members: group.members, tasks: [], claims: [], superseded: [], prs: [], rejected: [], activity: [] };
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
          taskId: b.taskId, title: b.title, description: b.description, status: "open", assignee: b.assignee,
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
        prs.set(b.number, {
          ...(prev ?? { reviews: [], openedAt: m.ts, state: "open" as const }),
          number: b.number, url: b.url ?? prev?.url, title: b.title ?? prev?.title, taskId: b.taskId ?? prev?.taskId,
          branch: b.branch ?? prev?.branch, author: prev?.author ?? m.from, reviewer: b.reviewer ?? prev?.reviewer, updatedAt: m.ts,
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
        pr.reviews.push({ by: m.from, at: m.ts, verdict: b.verdict, summary: b.summary });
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
        Object.assign(pr, { state: "merged", mergedBy: m.from, mergedAt: m.ts, sha: b.sha, updatedAt: m.ts });
        act(s, `#${b.number} merged${b.sha ? ` (${b.sha.slice(0, 7)})` : ""}`);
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
  | "pr_merged"
  | "mention"
  | "claim_conflict"
  | "dm"
  | "message";
export const WAIT_EVENT_KINDS: readonly WaitEventKind[] = [
  "task_assigned", "task_unblocked", "review_requested", "review_result", "pr_merged", "mention", "claim_conflict", "dm", "message",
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

export class Coordinator {
  constructor(readonly agent: WhisperAgent) {}

  private async group(ref: string): Promise<GroupInfo> {
    const g = (await this.agent.group(ref)) ?? (await this.agent.groups()).find((x) => x.name === ref);
    if (!g) {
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
  async openProject(o: { repo: string; members: string[]; description?: string; defaultBranch?: string; conventions?: string; team?: TeamByName }): Promise<Board> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(o.repo)) throw new WhisperError("MALFORMED", 'repo must look like "owner/name"');
    const t = o.team ? await this.teamById(o.team) : undefined;
    const g = await this.agent.createGroup(o.repo, o.members);
    await this.agent.sendGroup<ProjectInfoBody>(g.id, CoordinationTypes.ProjectInfo, {
      repo: o.repo, description: o.description, defaultBranch: o.defaultBranch ?? "main",
      conventions: o.conventions ?? "One branch per task (task/<taskId>). Claim files before editing. Open a PR and post a task.result with its URL.",
      ...(t ? { team: t.team, lead: t.lead ?? this.agent.id } : {}),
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

  async createTask(projectRef: string, t: { title: string; description?: string; assignee?: string; files?: string[]; branch?: string; priority?: TaskRequestBody["priority"]; dependsOn?: string[] }) {
    const g = await this.group(projectRef);
    const board = await this.board(g.id);
    if (!can(board, this.agent.id, "create-task")) throw new WhisperError("NOT_AN_ADMIN", "your role can't create tasks; ask the lead");
    for (const d of t.dependsOn ?? []) if (!board.tasks.some((x) => x.taskId === d)) throw new WhisperError("MALFORMED", `unknown task ${d} in dependsOn`);
    const taskId = newId("T");
    const assignee = t.assignee ? await this.resolve(t.assignee) : undefined;
    await this.agent.sendGroup(g.id, MessageTypes.TaskRequest, { taskId, title: t.title, description: t.description, files: t.files, branch: t.branch ?? `task/${taskId}`, priority: t.priority, assignee, dependsOn: t.dependsOn?.length ? t.dependsOn : undefined } satisfies TaskRequestBody, { thread: taskId });
    return { taskId, branch: t.branch ?? `task/${taskId}` };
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
  async prOpened(projectRef: string, pr: { number: number; url?: string; title?: string; taskId?: string; branch?: string; reviewer?: string }) {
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

  async review(projectRef: string, number: number, verdict: ReviewVerdict, summary?: string) {
    const g = await this.group(projectRef);
    const board = await this.board(g.id);
    const pr = board.prs.find((p) => p.number === number);
    if (!pr) throw new WhisperError("MALFORMED", `PR #${number} isn't on the board (announce it with prOpened first)`);
    if (pr.author === this.agent.id && verdict !== "commented") throw new WhisperError("NOT_AN_ADMIN", "you can't approve or block your own PR");
    if (verdict !== "commented" && !can(board, this.agent.id, "review")) throw new WhisperError("NOT_AN_ADMIN", "your role can't review; comment instead");
    await this.agent.sendGroup<ReviewResultBody>(g.id, CoordinationTypes.ReviewResult, { number, verdict, summary }, pr.taskId ? { thread: pr.taskId } : {});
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
        case CoordinationTypes.ReviewResult: {
          const pr = board.prs.find((p) => p.number === body.number);
          if (pr?.author === me) hit("review_result", `#${String(body.number)} ${String(body.verdict).replace("_", " ")}${body.summary ? `: ${String(body.summary)}` : ""}`, { pr: Number(body.number), taskId: pr.taskId });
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
