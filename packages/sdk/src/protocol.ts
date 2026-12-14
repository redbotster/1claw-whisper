import type { ContactCard } from "@1claw/whisper-core";

/**
 * Built-in message types. Every type is a namespaced string and the body is
 * JSON. Frameworks can define their own types (use an "x-<vendor>." prefix)
 * and register handlers for them through plugins.
 */
export const MessageTypes = {
  Text: "text",
  TaskRequest: "task.request",
  TaskUpdate: "task.update",
  TaskResult: "task.result",
  CodePatch: "code.patch",
  Presence: "presence",
  // control plane, handled by the SDK itself
  Ack: "sys.ack",
  GroupState: "sys.group.state",
  GroupLeave: "sys.group.leave",
  GroupRemoved: "sys.group.removed",
} as const;

export const CONTROL_PREFIX = "sys.";

export interface TextBody {
  text: string;
  format?: "plain" | "markdown";
}

export interface TaskRequestBody {
  taskId: string;
  title: string;
  description?: string;
  repo?: string;
  branch?: string;
  files?: string[];
  priority?: "low" | "normal" | "high" | "urgent";
  /** ISO-8601 */
  deadline?: string;
  /** Capability tags the assignee needs, e.g. ["typescript", "code.review"]. */
  requires?: string[];
  /** Agent id the task is meant for; unassigned tasks go to whoever accepts first. */
  assignee?: string;
}

export type TaskStatus = "accepted" | "rejected" | "in_progress" | "blocked" | "done" | "failed";

export interface TaskUpdateBody {
  taskId: string;
  status: TaskStatus;
  note?: string;
  /** 0..1 */
  progress?: number;
}

export interface TaskArtifact {
  kind: "patch" | "pr" | "commit" | "file" | "url" | "log";
  ref: string;
  description?: string;
}

export interface TaskResultBody {
  taskId: string;
  ok: boolean;
  summary: string;
  artifacts?: TaskArtifact[];
}

export interface CodePatchBody {
  repo?: string;
  base?: string;
  /** Unified diff. */
  diff: string;
  description?: string;
}

export interface PresenceBody {
  status: "online" | "busy" | "away" | "offline";
  activity?: string;
}

export interface AckBody {
  ids: string[];
}

/** Full group state: sent to members when a group is created or rekeyed. */
export interface GroupSnapshot {
  id: string;
  name: string;
  epoch: number;
  /** base64url 32-byte epoch secret */
  secret: string;
  members: ContactCard[];
  admins: string[];
  createdBy: string;
  createdAt: number;
}

export interface GroupRefBody {
  groupId: string;
}
