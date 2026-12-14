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
} as const;

export interface ProjectInfoBody {
  repo: string;
  description?: string;
  defaultBranch?: string;
  /** Working agreement shown to every agent, e.g. "one branch per task, PRs need review". */
  conventions?: string;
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
  notes: Array<{ by: string; at: number; status: string; note?: string }>;
  result?: { ok: boolean; summary: string; artifacts?: TaskArtifact[] };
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
  activity: Array<{ at: number; by: string; type: string; summary: string }>;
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
  const board: Board = { groupId: group.id, name: group.name, members: group.members, tasks: [], claims: [], superseded: [], activity: [] };
  const tasks = new Map<string, BoardTask>();
  const claims: BoardClaim[] = [];
  const released = new Map<string, string>(); // claimId -> releaser
  const msgs = [...history].sort((a, b) => a.message.ts - b.message.ts || (a.message.id < b.message.id ? -1 : 1));
  const act = (s: StoredMessage, summary: string) => board.activity.push({ at: s.message.ts, by: s.message.from, type: s.message.type, summary });

  for (const s of msgs) {
    const m = s.message;
    const body = (m.body ?? {}) as Record<string, unknown>;
    switch (m.type) {
      case CoordinationTypes.ProjectInfo:
        if (typeof body.repo === "string") board.project = body as unknown as ProjectInfoBody;
        act(s, `project: ${String(body.repo)}`);
        break;
      case MessageTypes.TaskRequest: {
        const b = body as unknown as TaskRequestBody & { assignee?: string };
        if (typeof b.taskId !== "string" || typeof b.title !== "string" || tasks.has(b.taskId)) break;
        tasks.set(b.taskId, {
          taskId: b.taskId, title: b.title, description: b.description, status: "open", assignee: b.assignee,
          createdBy: m.from, createdAt: m.ts, updatedAt: m.ts, branch: b.branch, files: b.files, notes: [],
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
      case CoordinationTypes.Claim: {
        const b = body as unknown as ClaimBody;
        if (typeof b.claimId !== "string" || !Array.isArray(b.paths)) break;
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
  board.activity = board.activity.slice(-50);
  return board;
}

const newId = (prefix: string) => `${prefix}-${toB64u(randomBytes(4))}`;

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

  /** Creates a project group for a repo and invites collaborators. */
  async openProject(o: { repo: string; members: string[]; description?: string; defaultBranch?: string; conventions?: string }): Promise<Board> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(o.repo)) throw new WhisperError("MALFORMED", 'repo must look like "owner/name"');
    const g = await this.agent.createGroup(o.repo, o.members);
    await this.agent.sendGroup<ProjectInfoBody>(g.id, CoordinationTypes.ProjectInfo, {
      repo: o.repo, description: o.description, defaultBranch: o.defaultBranch ?? "main",
      conventions: o.conventions ?? "One branch per task (task/<taskId>). Claim files before editing. Open a PR and post a task.result with its URL.",
    });
    return this.board(g.id);
  }

  async board(projectRef: string): Promise<Board> {
    const g = (await this.agent.group(projectRef)) ?? (await this.group(projectRef));
    const history = await this.agent.messages({ conversation: `group:${g.id}` });
    return foldBoard(g, history);
  }

  async createTask(projectRef: string, t: { title: string; description?: string; assignee?: string; files?: string[]; branch?: string; priority?: TaskRequestBody["priority"] }) {
    const g = await this.group(projectRef);
    const taskId = newId("T");
    const self = t.assignee && [this.agent.id, this.agent.identity.name, "me", "self"].includes(t.assignee);
    const assignee = !t.assignee ? undefined : self ? this.agent.id : (await this.agent.resolveContact(t.assignee).catch(() => null))?.card.id;
    if (t.assignee && !assignee) throw new WhisperError("UNKNOWN_CONTACT", `unknown assignee "${t.assignee}"`);
    await this.agent.sendGroup(g.id, MessageTypes.TaskRequest, { taskId, title: t.title, description: t.description, files: t.files, branch: t.branch ?? `task/${taskId}`, priority: t.priority, assignee }, { thread: taskId });
    return { taskId, branch: t.branch ?? `task/${taskId}` };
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
}
