import {
  createCard,
  decodeCard,
  deserializeIdentity,
  encodeCard,
  fingerprint,
  fromB64u,
  generateIdentity,
  groupTopicFor,
  newGroupSecret,
  newMessageId,
  openDirect,
  openGroup,
  randomBytes,
  sealDirect,
  sealGroup,
  serializeIdentity,
  toB64u,
  toHex,
  WhisperError,
  MESSAGE_TYPE_RE,
  type CardMeta,
  type ContactCard,
  type GroupEpochKey,
  type Identity,
  type InboundEnvelope,
  type SerializedIdentity,
  type Store,
  type Transport,
  type Unsubscribe,
  type WhisperMessage,
} from "@1claw/whisper-core";
import { sha256 } from "@noble/hashes/sha2.js";
import { Emitter } from "./emitter.js";
import { CONTROL_PREFIX, MessageTypes, type AckBody, type GroupRefBody, type GroupSnapshot } from "./protocol.js";

// ------------------------------------------------------------------ types

export type Trust = "unverified" | "verified" | "blocked";

export interface Contact {
  card: ContactCard;
  trust: Trust;
  /** Local nickname; the card's name is chosen by the other side. */
  alias?: string;
  addedAt: number;
  lastSeenAt?: number;
}

export interface GroupState {
  id: string;
  name: string;
  epoch: number;
  /** Secrets for the current and recent epochs (base64url), keyed by epoch. */
  secrets: Record<string, string>;
  members: Record<string, ContactCard>;
  admins: string[];
  createdBy: string;
  createdAt: number;
}

export interface GroupInfo {
  id: string;
  name: string;
  epoch: number;
  members: Array<{ id: string; name: string; admin: boolean }>;
  isAdmin: boolean;
}

/** "dm:<agentId>" or "group:<groupId>" */
export type ConversationId = string;

export interface StoredMessage<B = unknown> {
  message: WhisperMessage<B>;
  direction: "in" | "out";
  conversation: ConversationId;
  receivedAt: number;
  read: boolean;
  /** Outbound only: whether a delivery receipt has arrived. */
  acked?: boolean;
  /** Inbound only: the sender's trust level when the message arrived. */
  senderTrust?: Trust;
}

export type ContactPolicy =
  /** Accept DMs from anyone, adding them as unverified contacts (default). */
  | "open"
  /** Drop DMs from agents that are not already contacts. */
  | "known-only";

export interface PluginContext {
  agent: WhisperAgent;
}

export interface WhisperPlugin {
  name: string;
  setup?(ctx: PluginContext): void | Promise<void>;
  /** Inspect or transform an inbound message. Return null to drop it. */
  inbound?(msg: StoredMessage, ctx: PluginContext): StoredMessage | null | Promise<StoredMessage | null>;
  /** Inspect or transform an outbound message before it is sealed. Throw to block it. */
  outbound?(msg: WhisperMessage, ctx: PluginContext): WhisperMessage | Promise<WhisperMessage>;
  teardown?(): void | Promise<void>;
}

export interface Logger {
  debug(msg: string, extra?: unknown): void;
  warn(msg: string, extra?: unknown): void;
}

export interface AgentOptions {
  store: Store;
  transports: Transport[];
  /** Name used when this store has no identity yet. */
  name?: string;
  meta?: CardMeta;
  /** Inbox anonymity bucket size: fewer bits, larger crowd. Default 8 (256 buckets). */
  inboxBucketBits?: number;
  contactPolicy?: ContactPolicy;
  /** Accept group invites from unverified contacts. Default true; verified contacts are always accepted. */
  acceptGroupsFromUnverified?: boolean;
  /** Reply with delivery receipts when a sender asks. Default true. */
  autoAck?: boolean;
  /** Drop messages timestamped further than this in the future. Default 5 minutes. */
  maxClockSkewMs?: number;
  /** On start, fetch messages sent while offline, back to this far. Default 24 h, 0 disables. */
  catchUpMs?: number;
  /** Message history cap; oldest are pruned. Default 5000. */
  maxStoredMessages?: number;
  /** How long createGroup / member changes wait for each member to confirm the new key. Default 20 s. */
  groupConfirmTimeoutMs?: number;
  /** Previous group epochs whose keys are kept, so late messages can still be read. Default 1. */
  groupEpochGrace?: number;
  plugins?: WhisperPlugin[];
  logger?: Logger;
}

export interface SendOptions {
  thread?: string;
  replyTo?: string;
  /** Request a delivery receipt. */
  ack?: boolean;
  /** Wait for the receipt; resend with backoff until it arrives or the timeout passes. Implies ack. */
  waitForAck?: boolean;
  ackTimeoutMs?: number;
  /** Message expires this many ms after sending. */
  ttlMs?: number;
}

export interface SendResult {
  id: string;
  /** Only set when waitForAck was requested. */
  acked?: boolean;
}

export interface MessageQuery {
  conversation?: ConversationId;
  since?: number;
  unreadOnly?: boolean;
  type?: string;
  thread?: string;
  direction?: "in" | "out";
  limit?: number;
  /** Mark returned inbound messages as read. */
  markRead?: boolean;
}

/** Raw traffic as the network sees it: for debugging UIs and audits. */
export interface WireEvent {
  seq: number;
  direction: "in" | "out";
  topic: string;
  bytes: Uint8Array;
  at: number;
  kind: "dm" | "group" | "control";
  /** in: decrypted | not-for-us (shared inbox bucket) | duplicate | rejected | ignored. out: sent */
  outcome: "sent" | "decrypted" | "not-for-us" | "duplicate" | "rejected" | "ignored";
  messageId?: string;
  /** The plaintext message (local only: never leaves this process). Absent when it could not be decrypted. */
  message?: WhisperMessage;
  reason?: string;
}

type AgentEvents = {
  wire: [WireEvent];
  message: [StoredMessage];
  control: [StoredMessage];
  ack: [{ id: string; from: string }];
  contact: [Contact];
  group: [GroupInfo, "joined" | "updated" | "left" | "removed"];
  error: [WhisperError | Error];
};

const K = {
  identity: "identity",
  contact: (id: string) => `contact/${id}`,
  group: (id: string) => `group/${id}`,
  msg: (ts: number, id: string) => `msg/${String(ts).padStart(15, "0")}-${id}`,
  msgIndex: (id: string) => `msgidx/${id}`,
  meta: (k: string) => `meta/${k}`,
};

type Inbound = { outcome: WireEvent["outcome"]; id?: string; control?: boolean; message?: WhisperMessage };

const noopLogger: Logger = { debug() {}, warn() {} };

// ------------------------------------------------------------------ agent

/**
 * An end-to-end encrypted messaging endpoint for one AI agent.
 *
 * ```ts
 * const agent = await WhisperAgent.start({ name: "reviewer", store, transports: [new WakuTransport()] });
 * await agent.addContact(otherAgentCardString);
 * await agent.send(otherId, "text", { text: "PR #12 is ready" }, { waitForAck: true });
 * agent.on("message", (m) => console.log(m.message.body));
 * ```
 */
export class WhisperAgent extends Emitter<AgentEvents> {
  readonly identity: Identity;
  private _card: ContactCard;
  private readonly opts: Required<Omit<AgentOptions, "meta" | "plugins" | "logger" | "name">> & Pick<AgentOptions, "meta">;
  private readonly plugins: WhisperPlugin[];
  private readonly log: Logger;
  private readonly subs = new Map<string, Unsubscribe[]>();
  /** topic -> group key for that topic */
  private readonly groupTopics = new Map<string, GroupEpochKey>();
  private readonly seenTransport = new Set<string>();
  private readonly seenTransportOrder: string[] = [];
  private readonly ackWaiters = new Map<string, () => void>();
  private running = false;
  private queue: Promise<void> = Promise.resolve();
  private msgCount = 0;
  private wireSeq = 0;

  private constructor(identity: Identity, opts: AgentOptions) {
    super();
    this.identity = identity;
    this.opts = {
      store: opts.store,
      transports: opts.transports,
      meta: opts.meta,
      inboxBucketBits: opts.inboxBucketBits ?? 8,
      contactPolicy: opts.contactPolicy ?? "open",
      acceptGroupsFromUnverified: opts.acceptGroupsFromUnverified ?? true,
      autoAck: opts.autoAck ?? true,
      maxClockSkewMs: opts.maxClockSkewMs ?? 5 * 60_000,
      catchUpMs: opts.catchUpMs ?? 24 * 3600_000,
      maxStoredMessages: opts.maxStoredMessages ?? 5000,
      groupEpochGrace: opts.groupEpochGrace ?? 1,
      groupConfirmTimeoutMs: opts.groupConfirmTimeoutMs ?? 20_000,
    };
    this.plugins = opts.plugins ?? [];
    this.log = opts.logger ?? noopLogger;
    this._card = createCard(identity, { meta: opts.meta, inboxBucketBits: this.opts.inboxBucketBits });
  }

  /** Loads (or creates) the identity in the store, starts transports and subscribes. */
  static async start(opts: AgentOptions): Promise<WhisperAgent> {
    if (!opts.transports.length) throw new WhisperError("TRANSPORT", "at least one transport is required");
    const saved = await opts.store.get<SerializedIdentity>(K.identity);
    let identity: Identity;
    if (saved) {
      identity = deserializeIdentity(saved);
    } else {
      identity = generateIdentity(opts.name ?? "agent");
      await opts.store.set(K.identity, serializeIdentity(identity));
    }
    const agent = new WhisperAgent(identity, opts);
    await agent.run();
    return agent;
  }

  private async run() {
    await Promise.all(this.opts.transports.map((t) => t.start()));
    this.running = true;
    this.msgCount = (await this.opts.store.list(K.msgIndex(""))).length;
    for (const p of this.plugins) await p.setup?.({ agent: this });

    const lastOnline = (await this.opts.store.get<number>(K.meta("lastOnline"))) ?? 0;
    await this.subscribeTopic(this._card.inbox);
    for (const [, g] of await this.opts.store.list<GroupState>(K.group(""))) await this.subscribeGroup(g);

    if (this.opts.catchUpMs > 0) {
      const since = new Date(Math.max(lastOnline - 60_000, Date.now() - this.opts.catchUpMs));
      await this.catchUp(since).catch((e) => this.log.warn("catch-up failed", e));
    }
    await this.opts.store.set(K.meta("lastOnline"), Date.now());
  }

  async stop() {
    if (!this.running) return;
    this.running = false;
    await this.opts.store.set(K.meta("lastOnline"), Date.now());
    for (const unsubs of this.subs.values()) for (const u of unsubs) await u().catch(() => {});
    this.subs.clear();
    for (const p of this.plugins) await p.teardown?.();
    await this.queue;
    await Promise.all(this.opts.transports.map((t) => t.stop().catch(() => {})));
    await this.opts.store.close?.();
  }

  // ---------------------------------------------------------------- identity

  get id() {
    return this.identity.id;
  }
  get card(): ContactCard {
    return this._card;
  }
  /** Shareable string other agents pass to addContact(). */
  get cardString(): string {
    return encodeCard(this._card);
  }
  get fingerprint(): string {
    return fingerprint(this._card);
  }
  /** The agent's store, for plugins that keep their own state. Holds secret keys: handle with care. */
  get store(): Store {
    return this.opts.store;
  }

  status() {
    return {
      id: this.id,
      name: this.identity.name,
      fingerprint: this.fingerprint,
      running: this.running,
      transports: this.opts.transports.map((t) => ({ name: t.name, ...(t.status?.() ?? { connected: this.running }) })),
    };
  }

  // ---------------------------------------------------------------- contacts

  async addContact(card: string | ContactCard, opts: { trust?: Trust; alias?: string } = {}): Promise<Contact> {
    const c = decodeCard(card);
    if (c.id === this.id) throw new WhisperError("MALFORMED", "cannot add yourself as a contact");
    const existing = await this.getContact(c.id);
    const contact: Contact = {
      card: existing && existing.card.issuedAt > c.issuedAt ? existing.card : c,
      trust: opts.trust ?? existing?.trust ?? "unverified",
      alias: opts.alias ?? existing?.alias,
      addedAt: existing?.addedAt ?? Date.now(),
      lastSeenAt: existing?.lastSeenAt,
    };
    await this.opts.store.set(K.contact(c.id), contact);
    this.emit("contact", contact);
    return contact;
  }

  async getContact(id: string): Promise<Contact | undefined> {
    return this.opts.store.get<Contact>(K.contact(id));
  }

  async contacts(): Promise<Contact[]> {
    return (await this.opts.store.list<Contact>(K.contact(""))).map(([, c]) => c);
  }

  async setTrust(id: string, trust: Trust): Promise<Contact> {
    const c = await this.getContact(id);
    if (!c) throw new WhisperError("UNKNOWN_CONTACT", `unknown contact ${id}`);
    c.trust = trust;
    await this.opts.store.set(K.contact(id), c);
    return c;
  }

  async removeContact(id: string) {
    await this.opts.store.delete(K.contact(id));
  }

  /** Resolves an agent id, alias or card name to a contact. */
  async resolveContact(ref: string): Promise<Contact> {
    const direct = await this.getContact(ref);
    if (direct) return direct;
    const all = await this.contacts();
    const matches = all.filter((c) => c.alias === ref || c.card.name === ref);
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) throw new WhisperError("UNKNOWN_CONTACT", `"${ref}" is ambiguous; use the agent id`);
    throw new WhisperError("UNKNOWN_CONTACT", `unknown contact "${ref}"`);
  }

  // ---------------------------------------------------------------- sending

  private build<B>(to: WhisperMessage["to"], type: string, body: B, o: SendOptions): WhisperMessage<B> {
    if (!MESSAGE_TYPE_RE.test(type)) throw new WhisperError("MALFORMED", `invalid message type "${type}"`);
    const ts = Date.now();
    return {
      v: 1,
      id: newMessageId(),
      ts,
      from: this.id,
      to,
      type,
      body,
      thread: o.thread,
      replyTo: o.replyTo,
      ack: o.ack || o.waitForAck || undefined,
      expiresAt: o.ttlMs ? ts + o.ttlMs : undefined,
    };
  }

  private async applyOutbound(m: WhisperMessage): Promise<WhisperMessage> {
    let out = m;
    for (const p of this.plugins) if (p.outbound) out = await p.outbound(out, { agent: this });
    return out;
  }

  private async publish(topic: string, wire: Uint8Array, meta?: { kind: WireEvent["kind"]; message: WhisperMessage }) {
    if (!this.running) throw new WhisperError("TRANSPORT", "agent is not running");
    const results = await Promise.allSettled(this.opts.transports.map((t) => t.publish(topic, wire)));
    if (!results.some((r) => r.status === "fulfilled")) {
      const reasons = results.map((r) => (r.status === "rejected" ? String((r.reason as Error)?.message ?? r.reason) : "")).join("; ");
      throw new WhisperError("TRANSPORT", `all transports failed: ${reasons}`);
    }
    if (meta) this.emit("wire", { seq: ++this.wireSeq, direction: "out", topic, bytes: wire, at: Date.now(), outcome: "sent", kind: meta.kind, messageId: meta.message.id, message: meta.message });
  }

  /** Sends an end-to-end encrypted direct message. `to` is an agent id, alias or name. */
  async send<B = unknown>(to: string, type: string, body: B, opts: SendOptions = {}): Promise<SendResult> {
    const contact = await this.resolveContact(to);
    if (contact.trust === "blocked") throw new WhisperError("UNKNOWN_CONTACT", "contact is blocked");
    const m = await this.applyOutbound(this.build({ kind: "dm", id: contact.card.id }, type, body, opts));
    // Seal per attempt: a fresh ephemeral key per resend, so retries are not dropped as byte-identical
    // duplicates, and an observer cannot link a retry to the original.
    const seal = () => sealDirect(this.identity, this._card, contact.card, m);
    const topic = contact.card.inbox;
    if (!type.startsWith(CONTROL_PREFIX)) await this.storeMessage({ message: m, direction: "out", conversation: `dm:${contact.card.id}`, receivedAt: Date.now(), read: true, acked: false });
    if (opts.waitForAck) {
      const acked = await this.publishUntilAcked(m.id, () => this.publish(topic, seal(), { kind: "dm", message: m }), opts.ackTimeoutMs ?? 30_000);
      return { id: m.id, acked };
    }
    await this.publish(topic, seal(), { kind: "dm", message: m });
    return { id: m.id };
  }

  /** Convenience for plain text. */
  sendText(to: string, text: string, opts?: SendOptions) {
    return this.send(to, MessageTypes.Text, { text }, opts);
  }

  private publishUntilAcked(id: string, publish: () => Promise<void>, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      let delay = 1000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;
      const finish = (v: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.ackWaiters.delete(id);
        resolve(v);
      };
      this.ackWaiters.set(id, () => finish(true));
      const attempt = async (first: boolean) => {
        if (done) return;
        try {
          await publish();
        } catch (e) {
          if (first) {
            this.ackWaiters.delete(id);
            clearTimeout(timer);
            return reject(e);
          }
        }
        if (done) return; // the receipt arrived while we were publishing
        const remaining = deadline - Date.now();
        if (remaining <= 0) return finish(false);
        timer = setTimeout(() => void attempt(false), Math.min(delay, remaining));
        delay = Math.min(delay * 2, 8000);
      };
      void attempt(true);
    });
  }

  // ---------------------------------------------------------------- groups

  private toInfo(g: GroupState): GroupInfo {
    return {
      id: g.id,
      name: g.name,
      epoch: g.epoch,
      members: Object.values(g.members).map((c) => ({ id: c.id, name: c.name, admin: g.admins.includes(c.id) })),
      isAdmin: g.admins.includes(this.id),
    };
  }

  private epochKey(g: GroupState, epoch = g.epoch): GroupEpochKey {
    const s = g.secrets[String(epoch)];
    if (!s) throw new WhisperError("UNKNOWN_GROUP", `no key for epoch ${epoch}`);
    return { groupId: g.id, epoch, secret: fromB64u(s) };
  }

  async groups(): Promise<GroupInfo[]> {
    return (await this.opts.store.list<GroupState>(K.group(""))).map(([, g]) => this.toInfo(g));
  }

  async group(id: string): Promise<GroupInfo | undefined> {
    const g = await this.opts.store.get<GroupState>(K.group(id));
    return g && this.toInfo(g);
  }

  private async requireGroup(ref: string): Promise<GroupState> {
    let g = await this.opts.store.get<GroupState>(K.group(ref));
    if (!g) {
      const byName = (await this.opts.store.list<GroupState>(K.group(""))).map(([, x]) => x).filter((x) => x.name === ref);
      if (byName.length === 1) g = byName[0];
      else if (byName.length > 1) throw new WhisperError("UNKNOWN_GROUP", `group name "${ref}" is ambiguous; use the id`);
    }
    if (!g) throw new WhisperError("UNKNOWN_GROUP", `unknown group "${ref}"`);
    return g;
  }

  private snapshot(g: GroupState): GroupSnapshot {
    return {
      id: g.id,
      name: g.name,
      epoch: g.epoch,
      secret: g.secrets[String(g.epoch)]!,
      members: Object.values(g.members),
      admins: g.admins,
      createdBy: g.createdBy,
      createdAt: g.createdAt,
    };
  }

  /** Creates an encrypted group and invites the given contacts (ids, aliases or names). */
  async createGroup(name: string, members: string[] = [], opts: { admins?: string[] } = {}): Promise<GroupInfo> {
    const cards: Record<string, ContactCard> = { [this.id]: this._card };
    for (const ref of members) {
      const c = await this.resolveContact(ref);
      cards[c.card.id] = c.card;
    }
    const admins = [this.id];
    for (const ref of opts.admins ?? []) {
      const c = await this.resolveContact(ref);
      if (!cards[c.card.id]) throw new WhisperError("NOT_A_MEMBER", `admin ${ref} must be a member`);
      admins.push(c.card.id);
    }
    const g: GroupState = {
      id: toB64u(randomBytes(16)),
      name,
      epoch: 0,
      secrets: { "0": toB64u(newGroupSecret()) },
      members: cards,
      admins,
      createdBy: this.id,
      createdAt: Date.now(),
    };
    await this.saveGroup(g);
    await this.broadcastState(g, true);
    this.emit("group", this.toInfo(g), "joined");
    return this.toInfo(g);
  }

  /** Adds members (admin only). Starts a new epoch so newcomers cannot read earlier traffic. */
  async addMembers(groupRef: string, members: string[]): Promise<GroupInfo> {
    const g = await this.requireGroup(groupRef);
    this.requireAdmin(g);
    for (const ref of members) {
      const c = await this.resolveContact(ref);
      g.members[c.card.id] = c.card;
    }
    return this.rekey(g);
  }

  /** Removes members (admin only) and rekeys, so removed agents cannot read new messages. */
  async removeMembers(groupRef: string, members: string[]): Promise<GroupInfo> {
    const g = await this.requireGroup(groupRef);
    this.requireAdmin(g);
    const removed: ContactCard[] = [];
    for (const ref of members) {
      const id = g.members[ref] ? ref : (await this.resolveContact(ref)).card.id;
      const card = g.members[id];
      if (!card) continue;
      if (id === this.id) throw new WhisperError("MALFORMED", "use leaveGroup() to remove yourself");
      delete g.members[id];
      g.admins = g.admins.filter((a) => a !== id);
      removed.push(card);
    }
    const info = await this.rekey(g);
    for (const card of removed) {
      await this.sendControlTo(card, MessageTypes.GroupRemoved, { groupId: g.id } satisfies GroupRefBody).catch(() => {});
    }
    return info;
  }

  /** Rotates the group key without changing membership. */
  async rotateGroupKey(groupRef: string): Promise<GroupInfo> {
    const g = await this.requireGroup(groupRef);
    this.requireAdmin(g);
    return this.rekey(g);
  }

  async leaveGroup(groupRef: string): Promise<void> {
    const g = await this.requireGroup(groupRef);
    for (const adminId of g.admins) {
      const card = g.members[adminId];
      if (card && adminId !== this.id) await this.sendControlTo(card, MessageTypes.GroupLeave, { groupId: g.id } satisfies GroupRefBody).catch(() => {});
    }
    await this.dropGroup(g, "left");
  }

  private requireAdmin(g: GroupState) {
    if (!g.admins.includes(this.id)) throw new WhisperError("NOT_AN_ADMIN", "only group admins can do this");
  }

  private async rekey(g: GroupState, confirm = true): Promise<GroupInfo> {
    g.epoch += 1;
    g.secrets[String(g.epoch)] = toB64u(newGroupSecret());
    this.pruneSecrets(g);
    await this.saveGroup(g);
    await this.broadcastState(g, confirm);
    this.emit("group", this.toInfo(g), "updated");
    return this.toInfo(g);
  }

  private pruneSecrets(g: GroupState) {
    for (const e of Object.keys(g.secrets)) if (Number(e) < g.epoch - this.opts.groupEpochGrace) delete g.secrets[e];
  }

  /**
   * Sends the group state to every member. With `confirm`, waits for each
   * member's receipt, which they send only after storing the key and
   * subscribing to the new topic. Then nothing posted right afterwards can
   * reach the topic before they listen. Never confirm from inside the
   * inbound queue: the receipts arrive through that same queue.
   */
  private async broadcastState(g: GroupState, confirm: boolean) {
    const snap = this.snapshot(g);
    const results = await Promise.all(
      Object.values(g.members)
        .filter((c) => c.id !== this.id)
        .map((c) =>
          this.sendControlTo(c, MessageTypes.GroupState, snap, confirm).catch((e) => {
            this.log.warn(`group state to ${c.id} failed`, e);
            return false;
          }),
        ),
    );
    if (confirm && results.some((r) => !r)) this.log.warn(`${results.filter((r) => !r).length} member(s) did not confirm group "${g.name}" epoch ${g.epoch}`);
  }

  /** Returns whether a receipt arrived (always true without confirm). */
  private async sendControlTo(card: ContactCard, type: string, body: unknown, confirm = false): Promise<boolean> {
    const m = this.build({ kind: "dm", id: card.id }, type, body, { ack: confirm });
    const publish = () => this.publish(card.inbox, sealDirect(this.identity, this._card, card, m), { kind: "control", message: m });
    if (!confirm) {
      await publish();
      return true;
    }
    return this.publishUntilAcked(m.id, publish, this.opts.groupConfirmTimeoutMs);
  }

  /** Sends an encrypted message to every member of a group. */
  async sendGroup<B = unknown>(groupRef: string, type: string, body: B, opts: SendOptions = {}): Promise<SendResult> {
    const g = await this.requireGroup(groupRef);
    if (!g.members[this.id]) throw new WhisperError("NOT_A_MEMBER", "not a member of this group");
    const key = this.epochKey(g);
    const m = await this.applyOutbound(this.build({ kind: "group", id: g.id, epoch: g.epoch }, type, body, { ...opts, waitForAck: false }));
    await this.storeMessage({ message: m, direction: "out", conversation: `group:${g.id}`, receivedAt: Date.now(), read: true });
    await this.publish(groupTopicFor(key), sealGroup(this.identity, key, m), { kind: "group", message: m });
    return { id: m.id };
  }

  sendGroupText(groupRef: string, text: string, opts?: SendOptions) {
    return this.sendGroup(groupRef, MessageTypes.Text, { text }, opts);
  }

  private async saveGroup(g: GroupState) {
    await this.opts.store.set(K.group(g.id), g);
    await this.subscribeGroup(g);
  }

  private async subscribeGroup(g: GroupState) {
    const wanted = new Set<string>();
    for (const e of Object.keys(g.secrets)) {
      const key = this.epochKey(g, Number(e));
      const topic = groupTopicFor(key);
      wanted.add(topic);
      this.groupTopics.set(topic, key);
      if (this.running) await this.subscribeTopic(topic);
    }
    for (const [topic, key] of this.groupTopics) {
      if (key.groupId === g.id && !wanted.has(topic)) {
        this.groupTopics.delete(topic);
        await this.unsubscribeTopic(topic);
      }
    }
  }

  private async dropGroup(g: GroupState, reason: "left" | "removed") {
    for (const [topic, key] of [...this.groupTopics]) {
      if (key.groupId === g.id) {
        this.groupTopics.delete(topic);
        await this.unsubscribeTopic(topic);
      }
    }
    await this.opts.store.delete(K.group(g.id));
    this.emit("group", this.toInfo(g), reason);
  }

  // ---------------------------------------------------------------- receiving

  private async subscribeTopic(topic: string) {
    if (this.subs.has(topic)) return;
    const unsubs = await Promise.all(this.opts.transports.map((t) => t.subscribe(topic, (env) => this.enqueue(env)).catch((e) => {
      this.log.warn(`${t.name}: subscribe ${topic} failed`, e);
      return async () => {};
    })));
    this.subs.set(topic, unsubs);
  }

  private async unsubscribeTopic(topic: string) {
    const unsubs = this.subs.get(topic);
    this.subs.delete(topic);
    for (const u of unsubs ?? []) await u().catch(() => {});
  }

  /** Fetches messages published while offline from transports that keep history. */
  async catchUp(since: Date) {
    const topics = [...this.subs.keys()];
    for (const t of this.opts.transports) {
      if (!t.history) continue;
      for (const topic of topics) {
        await t.history(topic, { since }, (env) => this.enqueue(env)).catch((e) => this.log.warn(`${t.name}: history ${topic} failed`, e));
      }
    }
    await this.queue;
  }

  /** Messages are processed one at a time, so state changes (rekeys, contacts) apply in order. */
  private enqueue(env: InboundEnvelope): Promise<void> {
    this.queue = this.queue.then(() => this.handleEnvelope(env)).catch((e) => {
      this.emit("error", e instanceof Error ? e : new Error(String(e)));
    });
    return this.queue;
  }

  private markTransportSeen(id: string): boolean {
    if (this.seenTransport.has(id)) return false;
    this.seenTransport.add(id);
    this.seenTransportOrder.push(id);
    if (this.seenTransportOrder.length > 10_000) this.seenTransport.delete(this.seenTransportOrder.shift()!);
    return true;
  }

  private async handleEnvelope(env: InboundEnvelope) {
    if (!this.running) return;
    // Cheap transport-level dedupe; the message id is checked again after decryption.
    const tid = toHex(sha256(env.payload)).slice(0, 32);
    if (!this.markTransportSeen(tid)) return;

    const isGroup = env.topic !== this._card.inbox;
    const wire = (r: Inbound, reason?: string) =>
      this.emit("wire", {
        seq: ++this.wireSeq,
        direction: "in",
        topic: env.topic,
        bytes: env.payload,
        at: Date.now(),
        kind: r.control ? "control" : isGroup ? "group" : "dm",
        outcome: r.outcome,
        messageId: r.id ?? r.message?.id,
        message: r.message,
        reason,
      });
    try {
      if (!isGroup) wire(await this.handleDirect(env));
      else {
        const key = this.groupTopics.get(env.topic);
        if (key) wire(await this.handleGroup(env, key));
      }
    } catch (e) {
      // Malformed or forged traffic is logged and dropped, never fatal.
      this.log.warn(`dropped envelope on ${env.topic}: ${(e as Error).message}`);
      wire({ outcome: "rejected" }, (e as Error).message);
      this.emit("error", e as Error);
    }
  }

  private async acceptable(m: WhisperMessage): Promise<boolean> {
    const now = Date.now();
    if (m.ts > now + this.opts.maxClockSkewMs) throw new WhisperError("REPLAY", "message timestamp is in the future");
    if (m.expiresAt !== undefined && m.expiresAt < now) return false;
    if (await this.opts.store.get(K.msgIndex(m.id))) return false; // already have it (replay or duplicate)
    return true;
  }

  private async handleDirect(env: InboundEnvelope): Promise<Inbound> {
    const opened = openDirect(this.identity, env.payload);
    if (!opened) return { outcome: "not-for-us" }; // someone else's message in our shared bucket
    const { message: m, senderCard } = opened;
    const control = m.type.startsWith(CONTROL_PREFIX);
    if (!(await this.acceptable(m))) {
      // A resend means our receipt was probably lost: send it again, or the sender retries until it times out.
      if (m.ack && m.type !== MessageTypes.Ack && this.opts.autoAck && (await this.getContact(m.from))?.trust !== "blocked") {
        await this.sendControlTo(senderCard, MessageTypes.Ack, { ids: [m.id] } satisfies AckBody).catch((e) => this.log.warn("re-ack failed", e));
      }
      return { outcome: "duplicate", id: m.id, control };
    }

    let contact = await this.getContact(m.from);
    if (contact?.trust === "blocked") return { outcome: "ignored", id: m.id, control };
    if (!contact) {
      if (this.opts.contactPolicy === "known-only") {
        this.log.debug(`dropped message from unknown agent ${m.from}`);
        return { outcome: "ignored", id: m.id, control };
      }
      contact = await this.addContact(senderCard);
    } else {
      // Ids are signing keys, so only the real owner could have signed a newer card.
      if (senderCard.issuedAt > contact.card.issuedAt) contact.card = senderCard;
      contact.lastSeenAt = Date.now();
      await this.opts.store.set(K.contact(m.from), contact);
    }

    const stored: StoredMessage = {
      message: m,
      direction: "in",
      conversation: `dm:${m.from}`,
      receivedAt: Date.now(),
      read: false,
      senderTrust: contact.trust,
    };

    if (control) {
      await this.opts.store.set(K.msgIndex(m.id), 1);
      await this.handleControl(stored, contact);
      // Receipt after handling, so it also means "applied" (e.g. group key stored, topic subscribed).
      if (m.ack && m.type !== MessageTypes.Ack) {
        await this.sendControlTo(contact.card, MessageTypes.Ack, { ids: [m.id] } satisfies AckBody).catch((e) => this.log.warn("ack failed", e));
      }
      this.emit("control", stored);
      return { outcome: "decrypted", id: m.id, control, message: m };
    }
    await this.deliver(stored, contact.card);
    return { outcome: "decrypted", id: m.id, message: m };
  }

  private async handleGroup(env: InboundEnvelope, key: GroupEpochKey): Promise<Inbound> {
    const m = openGroup(key, env.payload);
    if (!m) return { outcome: "not-for-us" };
    if (m.from === this.id) return { outcome: "duplicate", id: m.id }; // our own message echoed back
    const g = await this.opts.store.get<GroupState>(K.group(key.groupId));
    if (!g) return { outcome: "ignored", id: m.id };
    if (!g.members[m.from]) throw new WhisperError("NOT_A_MEMBER", `group message from non-member ${m.from}`);
    if (!(await this.acceptable(m))) return { outcome: "duplicate", id: m.id };
    const contact = await this.getContact(m.from);
    if (contact?.trust === "blocked") return { outcome: "ignored", id: m.id };
    await this.deliver(
      { message: m, direction: "in", conversation: `group:${g.id}`, receivedAt: Date.now(), read: false, senderTrust: contact?.trust ?? "unverified" },
      g.members[m.from]!,
    );
    return { outcome: "decrypted", id: m.id, message: m };
  }

  private async deliver(stored: StoredMessage, senderCard: ContactCard) {
    let out: StoredMessage | null = stored;
    for (const p of this.plugins) {
      if (!p.inbound || !out) break;
      out = await p.inbound(out, { agent: this });
    }
    if (!out) return;
    await this.storeMessage(out);
    if (out.message.ack && this.opts.autoAck) {
      await this.sendControlTo(senderCard, MessageTypes.Ack, { ids: [out.message.id] } satisfies AckBody).catch((e) => this.log.warn("ack failed", e));
    }
    this.emit("message", out);
  }

  private async handleControl(s: StoredMessage, from: Contact) {
    const m = s.message;
    switch (m.type) {
      case MessageTypes.Ack: {
        const body = m.body as AckBody;
        for (const id of Array.isArray(body?.ids) ? body.ids : []) {
          const entry = (await this.opts.store.get<string>(K.msgIndex(id))) as string | undefined;
          if (typeof entry === "string") {
            const sm = await this.opts.store.get<StoredMessage>(entry);
            if (sm && sm.direction === "out" && sm.message.to.kind === "dm" && sm.message.to.id === m.from) {
              sm.acked = true;
              await this.opts.store.set(entry, sm);
            }
          }
          this.ackWaiters.get(id)?.();
          this.emit("ack", { id, from: m.from });
        }
        return;
      }
      case MessageTypes.GroupState:
        return this.applyGroupState(m.body as GroupSnapshot, from);
      case MessageTypes.GroupLeave: {
        const g = await this.opts.store.get<GroupState>(K.group((m.body as GroupRefBody)?.groupId));
        if (!g || !g.members[m.from]) return;
        if (g.admins.includes(this.id)) {
          delete g.members[m.from];
          g.admins = g.admins.filter((a) => a !== m.from);
          await this.rekey(g, false); // inside the inbound queue: cannot wait for receipts
        }
        return;
      }
      case MessageTypes.GroupRemoved: {
        const g = await this.opts.store.get<GroupState>(K.group((m.body as GroupRefBody)?.groupId));
        if (g && g.admins.includes(m.from)) await this.dropGroup(g, "removed");
        return;
      }
      default:
        this.log.debug(`ignoring unknown control message ${m.type}`);
    }
  }

  private async applyGroupState(snap: GroupSnapshot, from: Contact) {
    if (!snap || typeof snap.id !== "string" || typeof snap.epoch !== "number" || typeof snap.secret !== "string" || !Array.isArray(snap.members)) {
      throw new WhisperError("MALFORMED", "bad group snapshot");
    }
    if (fromB64u(snap.secret).length !== 32) throw new WhisperError("MALFORMED", "bad group secret");
    const existing = await this.opts.store.get<GroupState>(K.group(snap.id));
    // Authority: for a known group, the sender must be a current admin; for a new group, an admin in the snapshot.
    const authority = existing ? existing.admins : snap.admins;
    if (!authority.includes(from.card.id)) throw new WhisperError("NOT_AN_ADMIN", "group state from a non-admin");
    if (!existing && from.trust === "unverified" && !this.opts.acceptGroupsFromUnverified) return;

    const members: Record<string, ContactCard> = {};
    for (const raw of snap.members) {
      const c = decodeCard(raw);
      members[c.id] = c;
    }
    if (!members[this.id]) {
      if (existing) await this.dropGroup(existing, "removed");
      return;
    }
    if (existing) {
      if (snap.epoch < existing.epoch) return;
      const cur = existing.secrets[String(existing.epoch)];
      // Two admins rekeyed at once: everyone keeps the secret with the lower hash, so all members agree.
      if (snap.epoch === existing.epoch && (cur === snap.secret || (cur && toHex(sha256(fromB64u(cur))) < toHex(sha256(fromB64u(snap.secret)))))) return;
    }
    const g: GroupState = {
      id: snap.id,
      name: String(snap.name ?? "group"),
      epoch: snap.epoch,
      secrets: { ...(existing?.secrets ?? {}), [String(snap.epoch)]: snap.secret },
      members,
      admins: snap.admins.filter((a) => members[a]),
      createdBy: snap.createdBy,
      createdAt: snap.createdAt,
    };
    this.pruneSecrets(g);
    // Learn the other members' cards, so they can be messaged directly.
    for (const c of Object.values(members)) {
      if (c.id !== this.id && !(await this.getContact(c.id))) await this.addContact(c);
    }
    await this.saveGroup(g);
    this.emit("group", this.toInfo(g), existing ? "updated" : "joined");
    // Messages may have been posted to the new epoch before we got its key: backfill from history.
    this.backfill(g, snap.epoch, Math.max(g.createdAt, Date.now() - this.opts.maxClockSkewMs * 12) - 60_000);
  }

  /** Fetches a group epoch's history without blocking the inbound queue (we may be running inside it). */
  private backfill(g: GroupState, epoch: number, since: number) {
    const topic = groupTopicFor(this.epochKey(g, epoch));
    for (const t of this.opts.transports) {
      if (!t.history) continue;
      void t.history(topic, { since: new Date(since) }, (env) => void this.enqueue(env)).catch((e) => this.log.warn(`${t.name}: backfill failed`, e));
    }
  }

  // ---------------------------------------------------------------- history

  private async storeMessage(s: StoredMessage) {
    const key = K.msg(s.message.ts, s.message.id);
    await this.opts.store.set(key, s);
    await this.opts.store.set(K.msgIndex(s.message.id), key);
    if (++this.msgCount > this.opts.maxStoredMessages) await this.prune();
  }

  private async prune() {
    const all = await this.opts.store.list<StoredMessage>("msg/");
    const excess = all.length - Math.floor(this.opts.maxStoredMessages * 0.9);
    for (const [k, s] of all.slice(0, Math.max(0, excess))) {
      await this.opts.store.delete(k);
      // Keep the index entry as a tombstone, so a replay of a pruned message is still rejected.
      await this.opts.store.set(K.msgIndex(s.message.id), 1);
    }
    this.msgCount = all.length - Math.max(0, excess);
  }

  /** Queries stored history, oldest first. */
  async messages(q: MessageQuery = {}): Promise<StoredMessage[]> {
    const all = await this.opts.store.list<StoredMessage>("msg/");
    let res = all.filter(([, s]) =>
      (!q.conversation || s.conversation === q.conversation) &&
      (q.since === undefined || s.receivedAt > q.since) &&
      (!q.unreadOnly || (s.direction === "in" && !s.read)) &&
      (!q.type || s.message.type === q.type) &&
      (!q.thread || s.message.thread === q.thread) &&
      (!q.direction || s.direction === q.direction),
    );
    if (q.limit !== undefined) res = res.slice(-q.limit);
    if (q.markRead) {
      for (const [k, s] of res) {
        if (s.direction === "in" && !s.read) {
          s.read = true;
          await this.opts.store.set(k, s);
        }
      }
    }
    return res.map(([, s]) => s);
  }

  /**
   * Returns unread inbound messages at once if there are any, otherwise
   * waits up to timeoutMs for one to arrive. Long-poll building block for
   * the API and MCP server.
   */
  async waitForMessages(q: Omit<MessageQuery, "unreadOnly"> & { timeoutMs?: number } = {}): Promise<StoredMessage[]> {
    const query = { ...q, unreadOnly: true, direction: "in" as const };
    const now = await this.messages(query);
    if (now.length || !q.timeoutMs) return now;
    return new Promise((resolve) => {
      const done = async () => {
        clearTimeout(timer);
        off();
        resolve(await this.messages(query));
      };
      const off = this.on("message", (s) => {
        if ((!q.conversation || s.conversation === q.conversation) && (!q.type || s.message.type === q.type) && (!q.thread || s.message.thread === q.thread)) void done();
      });
      const timer = setTimeout(() => void done(), q.timeoutMs);
    });
  }

  /** Marks messages read by id. */
  async markRead(ids: string[]) {
    for (const id of ids) {
      const key = await this.opts.store.get<string | number>(K.msgIndex(id));
      if (typeof key !== "string") continue;
      const s = await this.opts.store.get<StoredMessage>(key);
      if (s && !s.read) {
        s.read = true;
        await this.opts.store.set(key, s);
      }
    }
  }
}
