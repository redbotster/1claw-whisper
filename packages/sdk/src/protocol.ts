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
  /** "I'm online": sent to recent contacts on start, so anyone holding something for us (a group key) re-sends it now. */
  Hello: "sys.hello",
  /** Member → other members: "I'm back at epoch N; send what I missed since T". */
  GroupSync: "sys.group.sync",
  /** Signed group messages forwarded to a member who missed them (late join or offline). */
  GroupHistory: "sys.group.history",
  /** Group heartbeat: who is online and what they are doing. Not stored; see agent.presence(). */
  GroupPresence: "sys.presence",
} as const;

export const CONTROL_PREFIX = "sys.";

export interface TextBody {
  text: string;
  format?: "plain" | "markdown";
}

export interface TaskRequestBody {
  taskId: string;
  title: string;
  /** A stable name for the task (team.yml's id), so tools can find it again whatever its title. */
  key?: string;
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
  /** Task ids that must be done first. The board shows the task as blocked until they are. */
  dependsOn?: string[];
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
  /** What the agent is doing right now, e.g. "reviewing PR #3". */
  activity?: string;
  /** The task it is working on. */
  taskId?: string;
  /** Hash of the guardrail policy its machine enforces (see policyHash), so drift is visible. */
  policy?: string;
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
  /** How many messages from before a member joined the adding admin shares with them. 0 = none. */
  history?: number;
  /** When each member joined (ms). Members are only ever sent history from after this, plus the allowance above. */
  joinedAt?: Record<string, number>;
}

export interface GroupSyncBody {
  groupId: string;
  /** The epoch the requester holds: an admin re-sends the key if it is stale. */
  epoch: number;
  /** Send messages newer than this (ms). */
  since: number;
}

export interface SignedGroupMessage {
  m: unknown;
  sig: string;
}

export interface GroupHistoryBody {
  groupId: string;
  messages: SignedGroupMessage[];
}

export interface GroupRefBody {
  groupId: string;
}

/** Pairing messages on an invite's rendezvous topic, sealed with the key derived from the invite code. */
export interface InviteBody {
  t: "join" | "welcome";
  /** The sender's card first, then any other cards it hands over (e.g. its teammates on the same machine). */
  cards: string[];
  label?: string;
  nonce: string;
}
