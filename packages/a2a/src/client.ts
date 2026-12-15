import type { WhisperAgent } from "@1claw/whisper-sdk";
import { AGENT_CARD_PATH, Role, TaskState, taskStateToJSON, type AgentCard, type Message, type Part, type Task } from "@a2a-js/sdk";
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory, RestTransportFactory, type Client } from "@a2a-js/sdk/client";
import { A2ABridge, cardForProxy, runningBridge, type A2ABridgeOptions } from "./bridge.js";

/**
 * The bridge for an agent, created and started on first use: one per agent, since it listens to the
 * agent's messages. Without an expose option it only calls out, and tells callers it exposes nothing.
 */
export function bridgeFor(agent: WhisperAgent, opts: Partial<A2ABridgeOptions> = {}): A2ABridge {
  return runningBridge(agent) ?? new A2ABridge(agent, { token: null, ...opts }).start();
}

/** A made-up origin the A2A client sees; every request to it goes over Whisper instead. */
export const TUNNEL_ORIGIN = "http://a2a.whisper.invalid";

/** A fetch that sends each request to a contact's exposed agent over Whisper. */
export function tunnelFetch(bridge: A2ABridge, contact: string, o: { acceptTimeoutMs?: number } = {}): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => (headers[k] = v));
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(await req.arrayBuffer());
    const res = await bridge.request(contact, { method: req.method, path: url.pathname + url.search, headers, body, signal: req.signal, ...o });
    if (url.pathname === `/${AGENT_CARD_PATH}` && res.ok) return Response.json(cardForProxy((await res.json()) as Record<string, unknown>, TUNNEL_ORIGIN));
    return res;
  };
}

/** Cards fetched recently, per bridge and contact: every call would otherwise cost a round trip first. */
const cards = new WeakMap<A2ABridge, Map<string, { card: AgentCard; at: number }>>();
const CARD_TTL_MS = 5 * 60_000;

/** Google's A2A client for a contact's exposed agent (JSON-RPC or HTTP+JSON, A2A 1.0 or 0.3). */
export async function a2aClient(bridge: A2ABridge, contact: string, o: { acceptTimeoutMs?: number } = {}): Promise<Client> {
  return (await connect(bridge, contact, o)).client;
}

async function connect(bridge: A2ABridge, contact: string, o: { acceptTimeoutMs?: number } = {}): Promise<{ client: Client; card: AgentCard }> {
  const fetchImpl = tunnelFetch(bridge, contact, o);
  const resolver = new DefaultAgentCardResolver({ fetchImpl, legacyCompat: { enabled: true } });
  const factory = new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl, legacyCompat: { enabled: true } }), new RestTransportFactory({ fetchImpl, legacyCompat: { enabled: true } })],
    cardResolver: resolver,
  });
  const id = (await bridge.agent.resolveContact(contact)).card.id;
  const cache = cards.get(bridge) ?? new Map<string, { card: AgentCard; at: number }>();
  cards.set(bridge, cache);
  let hit = cache.get(id);
  if (!hit || Date.now() - hit.at > CARD_TTL_MS) {
    hit = { card: await resolver.resolve(`${TUNNEL_ORIGIN}/`), at: Date.now() };
    cache.set(id, hit);
  }
  try {
    return { client: await factory.createFromAgentCard(hit.card), card: hit.card };
  } catch (e) {
    cache.delete(id);
    throw e;
  }
}

/** A contact's agent card, or undefined if it exposes none or doesn't answer in time. */
export async function a2aCard(bridge: A2ABridge, contact: string, acceptTimeoutMs = 8_000): Promise<AgentCard | undefined> {
  try {
    const res = await tunnelFetch(bridge, contact, { acceptTimeoutMs })(`${TUNNEL_ORIGIN}/${AGENT_CARD_PATH}`);
    return res.ok ? ((await res.json()) as AgentCard) : undefined;
  } catch {
    return undefined;
  }
}

const TERMINAL = new Set([TaskState.TASK_STATE_COMPLETED, TaskState.TASK_STATE_FAILED, TaskState.TASK_STATE_CANCELED, TaskState.TASK_STATE_REJECTED]);
const INTERRUPTED = new Set([TaskState.TASK_STATE_INPUT_REQUIRED, TaskState.TASK_STATE_AUTH_REQUIRED]);

/** Plain text for A2A parts: text as is, data as JSON, files by name. */
export function partsText(parts: Part[] | undefined): string {
  return (parts ?? [])
    .map((p) => {
      const c = p.content;
      if (!c) return "";
      if (c.$case === "text") return c.value;
      if (c.$case === "data") return JSON.stringify(c.value, null, 2);
      if (c.$case === "url") return `[file ${p.filename || ""} ${c.value}]`;
      return `[file ${p.filename || ""}, ${(c.value as Uint8Array).length} bytes, ${p.mediaType || "binary"}]`;
    })
    .filter(Boolean)
    .join("\n");
}

export interface A2AResult {
  /** "completed", "working", "input-required"…; "message" when the agent answered without a task. */
  state: string;
  taskId?: string;
  contextId?: string;
  /** The status message, or the agent's reply message. */
  message: string;
  /** Artifacts, each as "name: text". */
  artifacts: string[];
  /** True if the task is still running: check it later with a2aTask. */
  pending: boolean;
}

const stateName = (s: TaskState) => taskStateToJSON(s).replace(/^TASK_STATE_/, "").toLowerCase().replace(/_/g, "-");

export function summarizeTask(t: Task): A2AResult {
  const state = t.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED;
  return {
    state: stateName(state),
    taskId: t.id,
    contextId: t.contextId || undefined,
    message: partsText(t.status?.message?.parts),
    artifacts: (t.artifacts ?? []).map((a) => `${a.name || a.artifactId}: ${partsText(a.parts)}`),
    pending: !TERMINAL.has(state) && !INTERRUPTED.has(state),
  };
}

/**
 * Sends a text message to a contact's exposed agent and waits up to waitMs for the task to finish.
 * Streams when the agent can (one round trip, however many updates), else polls. A task still running
 * at the deadline keeps running: check it with a2aTask. Continue a conversation, or answer
 * input-required, with contextId and taskId.
 */
export async function a2aSend(
  bridge: A2ABridge,
  contact: string,
  o: { text: string; contextId?: string; taskId?: string; waitMs?: number; pollMs?: number },
): Promise<A2AResult> {
  const { client, card } = await connect(bridge, contact);
  const message: Message = {
    messageId: crypto.randomUUID(),
    contextId: o.contextId ?? "",
    taskId: o.taskId ?? "",
    role: Role.ROLE_USER,
    parts: [{ content: { $case: "text", value: o.text }, metadata: undefined, filename: "", mediaType: "text/plain" }],
    metadata: {},
    extensions: [],
    referenceTaskIds: [],
  };
  const waitMs = o.waitMs ?? 60_000;
  const deadline = Date.now() + waitMs;
  if (card.capabilities?.streaming) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), waitMs);
    let t: Task | undefined;
    try {
      for await (const e of client.sendMessageStream({ tenant: "", message, configuration: undefined, metadata: {} }, { signal: stop.signal })) {
        const p = e.payload;
        if (!p) continue;
        if (p.$case === "message") {
          const m = p.value;
          return { state: "message", contextId: m.contextId || undefined, taskId: m.taskId || undefined, message: partsText(m.parts), artifacts: [], pending: false };
        }
        if (p.$case === "task") t = { ...p.value, artifacts: [...(p.value.artifacts ?? [])] };
        else if (t && p.$case === "statusUpdate") t.status = p.value.status;
        else if (t && p.$case === "artifactUpdate") {
          const a = p.value.artifact;
          if (!a) continue;
          const i = t.artifacts.findIndex((x) => x.artifactId === a.artifactId);
          if (i < 0) t.artifacts.push(a);
          else t.artifacts[i] = p.value.append ? { ...t.artifacts[i]!, parts: [...t.artifacts[i]!.parts, ...a.parts] } : a;
        }
        if (t && !summarizeTask(t).pending) break;
      }
    } catch (e) {
      if (!stop.signal.aborted || !t) throw e;
    } finally {
      clearTimeout(timer);
      stop.abort(); // done reading: close the stream (the task itself isn't cancelled)
    }
    if (t) return summarizeTask(t);
  }

  const r = await client.sendMessage(
    { tenant: "", message, configuration: { acceptedOutputModes: [], taskPushNotificationConfig: undefined, returnImmediately: true }, metadata: {} },
    { signal: AbortSignal.timeout(Math.max(waitMs, 10 * 60_000)) },
  );
  if (!("status" in r)) {
    const m = r as Message;
    return { state: "message", contextId: m.contextId || undefined, taskId: m.taskId || undefined, message: partsText(m.parts), artifacts: [], pending: false };
  }
  let t = r as Task;
  // Quick tasks finish within a moment: look again soon, then back off.
  let pause = o.pollMs ?? 500;
  while (summarizeTask(t).pending && Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, Math.min(pause, Math.max(0, deadline - Date.now()))));
    pause = Math.min(pause * 2, o.pollMs ?? 5000);
    t = await client.getTask({ tenant: "", id: t.id, historyLength: 0 });
  }
  return summarizeTask(t);
}

/** Where a task stands now. */
export async function a2aTask(bridge: A2ABridge, contact: string, taskId: string): Promise<A2AResult> {
  const client = await a2aClient(bridge, contact);
  return summarizeTask(await client.getTask({ tenant: "", id: taskId, historyLength: 0 }));
}

/** Cancels a task. */
export async function a2aCancel(bridge: A2ABridge, contact: string, taskId: string): Promise<A2AResult> {
  const client = await a2aClient(bridge, contact);
  return summarizeTask(await client.cancelTask({ tenant: "", id: taskId, metadata: {} }));
}
