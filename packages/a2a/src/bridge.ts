import { Hono, type Context } from "hono";
import { equalBytes, randomBytes, toHex, utf8 } from "@1claw/whisper-core";
import { acceptInvite, createInvite, type Contact, type StoredMessage, type WhisperAgent } from "@1claw/whisper-sdk";

/**
 * A2A over Whisper.
 *
 * The bridge tunnels HTTP requests, not A2A semantics: a client's JSON-RPC or HTTP+JSON call to the
 * local proxy becomes Whisper messages to a contact, whose bridge replays it against the A2A agent it
 * exposes and sends the response back (streamed, for SSE). So every A2A method and version works
 * unchanged, and agent cards are rewritten to point at the proxy.
 */
export const A2A = {
  Request: "a2a.http.request",
  Accepted: "a2a.http.accepted",
  Response: "a2a.http.response",
  Chunk: "a2a.http.chunk",
  End: "a2a.http.end",
  Cancel: "a2a.http.cancel",
} as const;

/** Raw bytes per message. Base64 makes it ~80 KiB, inside Whisper's 120 KiB message limit. */
export const CHUNK_BYTES = 60 * 1024;
const REQUEST_HEADERS = ["content-type", "accept", "a2a-version", "a2a-extensions"];
const RESPONSE_HEADERS = ["content-type", "a2a-version", "a2a-extensions"];
const METHODS = new Set(["GET", "POST", "DELETE"]);
const CARD_PATHS = new Set(["/.well-known/agent-card.json", "/.well-known/agent.json"]);

interface RequestBody {
  rid: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  /** Base64, when it fits in one message. */
  body?: string;
  /** Otherwise the number of chunks that follow. */
  parts?: number;
}
interface ResponseBody {
  rid: string;
  status: number;
  headers: Record<string, string>;
  body?: string;
  /** Chunks follow, then an End with their count. */
  chunked?: boolean;
}
interface ChunkBody {
  rid: string;
  dir: "req" | "res";
  seq: number;
  data: string;
}
interface EndBody {
  rid: string;
  parts: number;
  error?: string;
}

export interface ExposeOptions {
  /** The A2A agent to expose: its base URL. Requests may reach paths under it, and its agent card. */
  url: string;
  /** Added to every request to it, e.g. its Authorization header. Callers' own credentials are never forwarded. */
  headers?: Record<string, string>;
  /** Who may call it: "verified" contacts (default), "any" contact that isn't blocked, or these contacts (by the alias you gave them, or agent id). */
  allow?: "verified" | "any" | string[];
  /** Concurrent requests per contact. Default 8. */
  maxConcurrent?: number;
  /** Longest a request to the agent may take. Default 30 min. */
  timeoutMs?: number;
}

export interface A2ABridgeOptions {
  /** Serve this A2A agent to Whisper contacts. Without it the bridge only reaches other agents. */
  expose?: ExposeOptions;
  /** Bearer token for the local proxy. null turns auth off (only for tests or a private socket). */
  token: string | null;
  /** How long the other side has to confirm a request. Default 30 s. The request expires after that. */
  acceptTimeoutMs?: number;
  /** How long to wait for the response to start. Default 10 min. */
  responseTimeoutMs?: number;
  /** Longest silence while a response is streaming. Default 10 min. */
  idleTimeoutMs?: number;
  /** Largest request or (non-streaming) response body. Default 8 MiB. */
  maxBodyBytes?: number;
  fetch?: typeof fetch;
  log?: (msg: string) => void;
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const pick = (h: Headers | Record<string, string>, names: string[]) => {
  const out: Record<string, string> = {};
  for (const n of names) {
    const v = h instanceof Headers ? h.get(n) : h[n];
    if (typeof v === "string" && v.length <= 1024) out[n] = v;
  }
  return out;
};
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
/** Same server, treating localhost, 127.0.0.1 and ::1 as one. */
function sameServer(a: URL, b: URL) {
  if (a.protocol !== b.protocol || a.port !== b.port) return false;
  return a.hostname === b.hostname || (LOOPBACK.has(a.hostname) && LOOPBACK.has(b.hostname));
}

/** Where a tunnelled path may go on the exposed agent, or undefined if it isn't allowed. */
export function exposedTarget(base: URL, path: string): URL | undefined {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return undefined;
  let u: URL;
  try {
    u = new URL(path, base.origin);
  } catch {
    return undefined;
  }
  if (u.origin !== base.origin) return undefined;
  if (CARD_PATHS.has(u.pathname)) return u;
  const prefix = base.pathname.replace(/\/+$/, "");
  return !prefix || u.pathname === prefix || u.pathname.startsWith(`${prefix}/`) ? u : undefined;
}

type Card = Record<string, unknown>;
type Iface = Record<string, unknown>;

/**
 * Exposing side: interface URLs on the agent's server become paths; gRPC and other servers are
 * dropped (only HTTP is tunnelled); push notifications are off (a webhook on the caller's machine
 * isn't reachable); credentials and signatures are removed, since this side adds its own
 * credentials and the rewritten card no longer matches its signature.
 */
export function cardForTunnel(card: Card, agentUrl: URL): Card {
  const rel = (u: unknown) => {
    try {
      const x = new URL(String(u), agentUrl);
      return sameServer(x, agentUrl) ? x.pathname + x.search : undefined;
    } catch {
      return undefined;
    }
  };
  const ifaces = (list: unknown, key: string) =>
    Array.isArray(list)
      ? list
          .filter((i): i is Iface => !!i && typeof i === "object" && String((i as Iface)[key]).toUpperCase() !== "GRPC")
          .map((i) => ({ ...i, url: rel(i.url) }))
          .filter((i) => i.url)
      : list;
  const c: Card = { ...card };
  if ("supportedInterfaces" in c) c.supportedInterfaces = ifaces(c.supportedInterfaces, "protocolBinding");
  if ("additionalInterfaces" in c) c.additionalInterfaces = ifaces(c.additionalInterfaces, "transport");
  if (typeof c.url === "string") c.url = rel(c.url) ?? "/";
  if (String(c.preferredTransport).toUpperCase() === "GRPC") c.preferredTransport = "JSONRPC";
  if (c.capabilities && typeof c.capabilities === "object") c.capabilities = { ...(c.capabilities as object), pushNotifications: false };
  delete c.signatures;
  if ("securitySchemes" in c) c.securitySchemes = {};
  if ("securityRequirements" in c) c.securityRequirements = [];
  if ("security" in c) c.security = [];
  if (Array.isArray(c.skills)) c.skills = c.skills.map((s: unknown) => (s && typeof s === "object" ? { ...(s as object), securityRequirements: [], security: [] } : s));
  return c;
}

/** Calling side: the card's paths become URLs on this proxy. */
export function cardForProxy(card: Card, base: string): Card {
  const abs = (u: unknown) => (typeof u === "string" && u.startsWith("/") ? base + u : u);
  const c: Card = { ...card };
  for (const k of ["supportedInterfaces", "additionalInterfaces"]) {
    if (Array.isArray(c[k])) c[k] = (c[k] as Iface[]).map((i) => ({ ...i, url: abs(i.url) }));
  }
  if (typeof c.url === "string") c.url = abs(c.url);
  return c;
}

/** Puts numbered chunks back in order and hands them on; finishes when the count is known and reached. */
class Assembler {
  private readonly buf = new Map<number, Uint8Array>();
  private next = 0;
  private total?: number;
  private error?: string;
  private size = 0;
  finished = false;
  private sink: ((b: Uint8Array) => void) | undefined;
  private readonly held: Uint8Array[] = [];
  private onDone?: (error?: string) => void;
  constructor(private readonly max: number) {}

  /** Starts handing data on (anything already received first). */
  drainTo(sink: (b: Uint8Array) => void, onDone: (error?: string) => void) {
    this.sink = sink;
    this.onDone = onDone;
    for (const b of this.held.splice(0)) sink(b);
    this.check();
  }
  add(seq: number, data: Uint8Array) {
    if (this.finished || seq < this.next || this.buf.has(seq) || !Number.isInteger(seq)) return;
    this.size += data.length;
    if (this.size > this.max) return this.end(this.next, `body larger than ${this.max} bytes`);
    this.buf.set(seq, data);
    while (this.buf.has(this.next)) {
      const d = this.buf.get(this.next)!;
      this.buf.delete(this.next++);
      if (this.sink) this.sink(d);
      else this.held.push(d);
    }
    this.check();
  }
  end(parts: number, error?: string) {
    if (this.total !== undefined) return;
    this.total = error ? this.next : parts;
    this.error = error;
    this.check();
  }
  private check() {
    if (this.finished || this.total === undefined || this.next < this.total || !this.onDone) return;
    this.finished = true;
    this.onDone(this.error);
  }
}

interface Outgoing {
  to: string;
  accepted: () => void;
  head: (r: ResponseBody) => void;
  asm: Assembler;
}
interface Incoming {
  from: string;
  req: RequestBody;
  asm: Assembler;
  abort: AbortController;
  timer?: ReturnType<typeof setTimeout>;
}

export interface A2ACall {
  /** in: a contact called the agent this bridge exposes. out: this agent called a contact's. */
  direction: "in" | "out";
  /** The other side's agent id. */
  peer: string;
  method: string;
  path: string;
  /** HTTP status, or 0 when there was no answer. */
  status: number;
  ms: number;
  error?: string;
}

/** The started bridge of each agent: there must be only one, or both would answer every call. */
const running = new WeakMap<WhisperAgent, A2ABridge>();
export const runningBridge = (agent: WhisperAgent) => running.get(agent);

export class A2ABridge {
  private readonly out = new Map<string, Outgoing>();
  private readonly inc = new Map<string, Incoming>();
  private readonly running = new Map<string, number>();
  /** Request chunks that arrived before their request (delivery order isn't guaranteed). */
  private readonly early = new Map<string, { at: number; chunks: Array<[number, Uint8Array]> }>();
  private off?: () => void;
  private readonly o: Required<Omit<A2ABridgeOptions, "expose" | "token">> & Pick<A2ABridgeOptions, "expose" | "token">;
  private target?: URL;
  private readonly callListeners = new Set<(c: A2ACall) => void>();

  constructor(
    readonly agent: WhisperAgent,
    opts: A2ABridgeOptions,
  ) {
    this.o = {
      acceptTimeoutMs: 30_000,
      responseTimeoutMs: 10 * 60_000,
      idleTimeoutMs: 10 * 60_000,
      maxBodyBytes: 8 * 1024 * 1024,
      fetch: globalThis.fetch,
      log: () => {},
      ...opts,
    };
    if (opts.token !== null && (!opts.token || opts.token.length < 16)) throw new Error("A2A bridge token must be at least 16 characters (or null for no auth)");
    this.setExpose(opts.expose);
  }

  /** Starts, changes or (with undefined) stops serving an A2A agent to contacts. */
  setExpose(e: ExposeOptions | undefined) {
    if (e) {
      const u = new URL(e.url);
      if (!/^https?:$/.test(u.protocol)) throw new Error(`expose: ${e.url} is not an http(s) URL`);
      this.target = u;
    } else this.target = undefined;
    this.o.expose = e;
  }

  get exposed(): ExposeOptions | undefined {
    return this.o.expose;
  }

  /** Called for every call served to or made by this agent, when it finishes. */
  onCall(fn: (c: A2ACall) => void): () => void {
    this.callListeners.add(fn);
    return () => this.callListeners.delete(fn);
  }
  private emitCall(c: A2ACall) {
    for (const f of this.callListeners) {
      try {
        f(c);
      } catch {
        // a listener's failure must not break the bridge
      }
    }
  }

  start() {
    const other = running.get(this.agent);
    if (other && other !== this) throw new Error("this agent already has an A2A bridge running (use bridgeFor)");
    running.set(this.agent, this);
    this.off ??= this.agent.on("message", (s: StoredMessage) => {
      if (!s.message.type.startsWith("a2a.http.") || !s.conversation.startsWith("dm:")) return;
      void this.agent.markRead([s.message.id]).catch(() => undefined);
      void this.onMessage(s).catch((e) => this.o.log(`a2a: ${(e as Error).message}`));
    });
    return this;
  }

  stop() {
    if (running.get(this.agent) === this) running.delete(this.agent);
    this.off?.();
    this.off = undefined;
    for (const i of this.inc.values()) i.abort.abort();
  }

  // ---------------------------------------------------------------- messages
  private async onMessage(s: StoredMessage) {
    const m = s.message;
    const b = (m.body ?? {}) as Record<string, unknown>;
    const rid = typeof b.rid === "string" ? b.rid.slice(0, 64) : "";
    if (!rid) return;
    // Replies are accepted only from the contact the request went to.
    const o = this.out.get(rid);
    if (o && o.to === m.from) {
      if (m.type === A2A.Accepted) o.accepted();
      else if (m.type === A2A.Response) o.head(b as unknown as ResponseBody);
      else if (m.type === A2A.Chunk && b.dir === "res") o.asm.add(Number(b.seq), unb64(String(b.data ?? "")));
      else if (m.type === A2A.End) o.asm.end(Number(b.parts), typeof b.error === "string" ? b.error.slice(0, 500) : undefined);
      return;
    }
    const key = `${m.from}|${rid}`;
    if (m.type === A2A.Request) return this.onRequest(m.from, b as unknown as RequestBody, key);
    const i = this.inc.get(key);
    if (m.type === A2A.Chunk && b.dir === "req") {
      const data = unb64(String(b.data ?? ""));
      if (i) return i.asm.add(Number(b.seq), data);
      const now = Date.now();
      for (const [k, e] of this.early) if (now - e.at > this.o.acceptTimeoutMs * 4) this.early.delete(k);
      const e = this.early.get(key) ?? { at: now, chunks: [] };
      if (this.early.size < 64 && e.chunks.length * CHUNK_BYTES < this.o.maxBodyBytes) {
        e.chunks.push([Number(b.seq), data]);
        this.early.set(key, e);
      }
      return;
    }
    if (!i) return;
    else if (m.type === A2A.Cancel) i.abort.abort();
  }

  private send(to: string, type: string, body: unknown, ttlMs = this.o.responseTimeoutMs + this.o.idleTimeoutMs) {
    return this.agent.send(to, type, body, { ttlMs }).catch((e) => this.o.log(`a2a: send ${type} failed: ${(e as Error).message}`));
  }

  private async allowed(from: string): Promise<Contact | undefined> {
    const c = await this.agent.getContact(from);
    if (!c || c.trust === "blocked") return undefined;
    const allow = this.o.expose?.allow ?? "verified";
    if (allow === "any") return c;
    if (allow === "verified") return c.trust === "verified" ? c : undefined;
    // Only names we chose (aliases) or ids: a card's own name is whatever its owner typed.
    return allow.some((a) => a === c.card.id || (!!c.alias && a === c.alias)) ? c : undefined;
  }

  // ---------------------------------------------------------------- exposing side
  private async onRequest(from: string, req: RequestBody, key: string) {
    const fail = (status: number, message: string) => {
      this.o.log(`a2a: refused ${req.method} ${req.path} from ${from.slice(0, 14)}: ${message}`);
      return this.send(from, A2A.Response, { rid: req.rid, status, headers: { "content-type": "application/json" }, body: b64(utf8(JSON.stringify({ error: { message } }))) } satisfies ResponseBody);
    };
    if (this.inc.has(key)) return; // a resend of one we already have
    if (!this.target || !this.o.expose) return fail(404, "this Whisper agent doesn't expose an A2A agent");
    const contact = await this.allowed(from);
    if (!contact) return fail(403, "not allowed to use this A2A agent (ask its owner to verify you or allow you)");
    const method = String(req.method).toUpperCase();
    if (!METHODS.has(method)) return fail(405, `method ${method} not supported`);
    const target = exposedTarget(this.target, String(req.path));
    if (!target) return fail(403, `path ${String(req.path).slice(0, 100)} isn't part of the exposed agent`);
    const n = this.running.get(from) ?? 0;
    if (n >= (this.o.expose.maxConcurrent ?? 8)) return fail(429, "too many requests in progress");

    const asm = new Assembler(this.o.maxBodyBytes);
    const inc: Incoming = { from, req, asm, abort: new AbortController() };
    this.inc.set(key, inc);
    for (const [seq, data] of this.early.get(key)?.chunks ?? []) asm.add(seq, data);
    this.early.delete(key);
    this.running.set(from, n + 1);
    const done = () => {
      clearTimeout(inc.timer);
      this.inc.delete(key);
      this.running.set(from, Math.max(0, (this.running.get(from) ?? 1) - 1));
    };
    await this.send(from, A2A.Accepted, { rid: req.rid });

    try {
      const parts: Uint8Array[] = [];
      if (req.body !== undefined) parts.push(unb64(req.body));
      else if (req.parts) {
        const err = await new Promise<string | undefined>((resolve) => {
          inc.timer = setTimeout(() => resolve("request body didn't arrive"), this.o.acceptTimeoutMs * 4);
          asm.drainTo((b) => parts.push(b), resolve);
          asm.end(Math.min(Number(req.parts), 1 + Math.ceil(this.o.maxBodyBytes / CHUNK_BYTES)));
        });
        clearTimeout(inc.timer);
        if (err) return void (await fail(400, err));
      }
      inc.timer = setTimeout(() => inc.abort.abort(), this.o.expose.timeoutMs ?? 30 * 60_000);
      const body = parts.length ? Buffer.concat(parts) : undefined;
      const headers = { ...pick(req.headers ?? {}, REQUEST_HEADERS), ...(this.o.expose.headers ?? {}) };
      this.o.log(`a2a: ${contact.alias ?? contact.card.name} → ${method} ${target.pathname}`);
      const t0 = Date.now();
      const res = await this.o.fetch(target, { method, headers, body: method === "GET" ? undefined : body, signal: inc.abort.signal });
      await this.respond(from, req.rid, res, CARD_PATHS.has(target.pathname));
      this.emitCall({ direction: "in", peer: from, method, path: target.pathname, status: res.status, ms: Date.now() - t0 });
    } catch (e) {
      const status = inc.abort.signal.aborted ? 504 : 502;
      this.emitCall({ direction: "in", peer: from, method, path: String(req.path), status, ms: 0, error: (e as Error).message });
      await fail(status, `the A2A agent didn't answer: ${(e as Error).message}`);
    } finally {
      done();
    }
  }

  private async respond(to: string, rid: string, res: Response, isCard: boolean) {
    const headers = pick(res.headers, RESPONSE_HEADERS);
    const stream = /text\/event-stream/i.test(headers["content-type"] ?? "");
    if (!stream) {
      let bytes: Uint8Array = new Uint8Array(await res.arrayBuffer());
      if (bytes.length > this.o.maxBodyBytes) throw new Error(`response larger than ${this.o.maxBodyBytes} bytes`);
      if (isCard && res.ok) {
        try {
          bytes = utf8(JSON.stringify(cardForTunnel(JSON.parse(Buffer.from(bytes).toString("utf8")) as Card, this.target!)));
        } catch {
          // not JSON: pass it through
        }
      }
      if (bytes.length <= CHUNK_BYTES) return void (await this.send(to, A2A.Response, { rid, status: res.status, headers, body: b64(bytes) } satisfies ResponseBody));
      await this.send(to, A2A.Response, { rid, status: res.status, headers, chunked: true } satisfies ResponseBody);
      let seq = 0;
      for (let i = 0; i < bytes.length; i += CHUNK_BYTES) await this.send(to, A2A.Chunk, { rid, dir: "res", seq: seq++, data: b64(bytes.subarray(i, i + CHUNK_BYTES)) } satisfies ChunkBody);
      return void (await this.send(to, A2A.End, { rid, parts: seq } satisfies EndBody));
    }
    // Server-sent events: pass each piece on as it comes.
    await this.send(to, A2A.Response, { rid, status: res.status, headers, chunked: true } satisfies ResponseBody);
    let seq = 0;
    let error: string | undefined;
    const reader = res.body!.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let i = 0; i < value.length; i += CHUNK_BYTES) await this.send(to, A2A.Chunk, { rid, dir: "res", seq: seq++, data: b64(value.subarray(i, i + CHUNK_BYTES)) } satisfies ChunkBody);
      }
    } catch (e) {
      error = `stream broke off: ${(e as Error).message}`;
    }
    await this.send(to, A2A.End, { rid, parts: seq, ...(error ? { error } : {}) } satisfies EndBody);
  }

  // ---------------------------------------------------------------- calling side
  /** Sends one HTTP request to a contact's exposed agent and returns its response, streamed. */
  async request(contactRef: string, init: { method: string; path: string; headers?: Record<string, string>; body?: Uint8Array; signal?: AbortSignal; acceptTimeoutMs?: number }): Promise<Response> {
    const t0 = Date.now();
    let peer = contactRef;
    try {
      const res = await this.requestInner(contactRef, init, (id) => (peer = id));
      this.emitCall({ direction: "out", peer, method: init.method, path: init.path, status: res.status, ms: Date.now() - t0 });
      return res;
    } catch (e) {
      this.emitCall({ direction: "out", peer, method: init.method, path: init.path, status: 0, ms: Date.now() - t0, error: (e as Error).message });
      throw e;
    }
  }

  private async requestInner(
    contactRef: string,
    init: { method: string; path: string; headers?: Record<string, string>; body?: Uint8Array; signal?: AbortSignal; acceptTimeoutMs?: number },
    seen: (id: string) => void,
  ): Promise<Response> {
    const contact = await this.agent.resolveContact(contactRef);
    if (contact.trust === "blocked") throw new BridgeError(403, "that contact is blocked");
    if (init.body && init.body.length > this.o.maxBodyBytes) throw new BridgeError(413, `request larger than ${this.o.maxBodyBytes} bytes`);
    const rid = toHex(randomBytes(12));
    const to = contact.card.id;
    seen(to);
    const acceptMs = init.acceptTimeoutMs ?? this.o.acceptTimeoutMs;
    const asm = new Assembler(this.o.maxBodyBytes * 8);
    let accept!: () => void;
    let onHead!: (r: ResponseBody) => void;
    const accepted = new Promise<void>((r) => (accept = r));
    const head = new Promise<ResponseBody>((r) => (onHead = r));
    this.out.set(rid, { to, asm, accepted: () => accept(), head: (h) => (accept(), onHead(h)) });
    const cleanup = () => this.out.delete(rid);
    const cancel = () => {
      if (!this.out.has(rid)) return;
      cleanup();
      void this.send(to, A2A.Cancel, { rid });
    };
    // The caller gave up: stop waiting, end a stream that's being read, and tell the other side.
    const abortError = () => (init.signal?.reason instanceof Error ? init.signal.reason : new DOMException("The operation was aborted.", "AbortError"));
    let endStream: ((e: Error) => void) | undefined;
    let rejectAbort!: (e: Error) => void;
    const aborted = new Promise<never>((_, rej) => (rejectAbort = rej));
    aborted.catch(() => undefined);
    const onAbort = () => {
      cancel();
      rejectAbort(abortError());
      endStream?.(abortError());
    };
    if (init.signal?.aborted) throw abortError();
    init.signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = <T>(p: Promise<T>, ms: number, why: BridgeError) => {
      let t: ReturnType<typeof setTimeout>;
      return Promise.race([p, aborted, new Promise<never>((_, rej) => (t = setTimeout(() => rej(why), ms)))]).finally(() => clearTimeout(t));
    };

    try {
      const body = init.body ?? new Uint8Array();
      const parts = body.length > CHUNK_BYTES ? Math.ceil(body.length / CHUNK_BYTES) : 0;
      const req: RequestBody = { rid, method: init.method, path: init.path, headers: pick(init.headers ?? {}, REQUEST_HEADERS), ...(parts ? { parts } : body.length ? { body: b64(body) } : {}) };
      // The request expires if it isn't confirmed in time, so an agent that comes online later doesn't run a stale call.
      await this.send(to, A2A.Request, req, acceptMs);
      for (let i = 0; i < parts; i++) await this.send(to, A2A.Chunk, { rid, dir: "req", seq: i, data: b64(body.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)) } satisfies ChunkBody, this.o.acceptTimeoutMs * 4);
      const name = contact.alias ?? contact.card.name;
      await timeout(accepted, acceptMs, new BridgeError(504, `${name} didn't answer over Whisper within ${acceptMs / 1000} s: it is offline, or doesn't expose an A2A agent`));
      const h = await timeout(head, this.o.responseTimeoutMs, new BridgeError(504, `${name}'s A2A agent didn't respond within ${this.o.responseTimeoutMs / 1000} s`));
      const status = Number(h.status) >= 200 && Number(h.status) <= 599 ? Number(h.status) : 502;
      const headers = pick(h.headers ?? {}, RESPONSE_HEADERS);
      if (!h.chunked) {
        cleanup();
        return new Response(status === 204 || status === 304 ? null : unb64(h.body ?? ""), { status, headers });
      }
      let idle: ReturnType<typeof setTimeout> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start: (ctl) => {
          endStream = (e) => {
            clearTimeout(idle);
            try {
              ctl.error(e);
            } catch {
              // already closed
            }
          };
          const arm = () => {
            clearTimeout(idle);
            idle = setTimeout(() => {
              cancel();
              ctl.error(new Error("response stalled"));
            }, this.o.idleTimeoutMs);
          };
          arm();
          asm.drainTo(
            (b) => {
              arm();
              ctl.enqueue(b);
            },
            (err) => {
              clearTimeout(idle);
              cleanup();
              if (err) ctl.error(new Error(err));
              else ctl.close();
            },
          );
        },
        cancel: () => {
          clearTimeout(idle);
          cancel();
        },
      });
      return new Response(stream, { status, headers });
    } catch (e) {
      cancel();
      throw e;
    }
  }

  // ---------------------------------------------------------------- local HTTP proxy
  /**
   * The local A2A endpoint:
   *   /agents                     your contacts, with their A2A URLs
   *   /agents/<contact>/...       that contact's exposed agent (card at .well-known/agent-card.json)
   *   /me, /pair/invite, /pair/join
   */
  app(o: { token?: string | null } = {}): Hono {
    const app = new Hono();
    const token = o.token !== undefined ? o.token : this.o.token;
    if (token !== null && (!token || token.length < 16)) throw new Error("A2A proxy token must be at least 16 characters (or null for no auth)");
    const expected = token ? utf8(`Bearer ${token}`) : undefined;
    app.get("/health", (c) => c.json({ ok: true }));
    app.use("*", async (c, next) => {
      if (!expected) return next();
      const got = utf8(c.req.header("authorization") ?? "");
      if (!equalBytes(got, expected)) return c.json({ error: { message: "missing or invalid bearer token" } }, 401);
      return next();
    });
    app.get("/me", (c) =>
      c.json({ name: this.agent.identity.name, id: this.agent.id, fingerprint: this.agent.fingerprint, card: this.agent.cardString, exposes: this.o.expose ? this.target!.href : null }),
    );
    app.post("/pair/invite", async (c) => {
      const inv = await createInvite(this.agent, { label: "A2A" });
      void inv.joined.then((r) => this.o.log(`a2a: paired with ${r.peer.card.name}`)).catch(() => undefined);
      return c.json({ code: inv.code, expires: new Date(inv.expiresAt).toISOString() });
    });
    app.post("/pair/join", async (c) => {
      const b = (await c.req.json().catch(() => ({}))) as { code?: string };
      if (!b.code) return c.json({ error: { message: "code required" } }, 400);
      const r = await acceptInvite(this.agent, b.code, { timeoutMs: 120_000 });
      return c.json({ joined: r.peer.card.name, id: r.peer.card.id });
    });
    app.get("/agents", async (c) => {
      const origin = new URL(c.req.url).origin;
      const list = (await this.agent.contacts()).filter((x) => x.trust !== "blocked");
      return c.json({
        agents: list.map((x) => {
          const base = `${origin}/agents/${encodeURIComponent(x.alias ?? x.card.name)}`;
          // The trailing slash matters: A2A clients resolve the card path relative to this URL.
          return { name: x.card.name, alias: x.alias, id: x.card.id, trust: x.trust, url: `${base}/`, card: `${base}/.well-known/agent-card.json` };
        }),
      });
    });
    const tunnel = async (c: Context) => {
      const url = new URL(c.req.url);
      const m = /^\/agents\/([^/]+)(\/.*)?$/.exec(url.pathname);
      if (!m) return c.json({ error: { message: "not found" } }, 404);
      const ref = decodeURIComponent(m[1]!);
      const path = (m[2] ?? "/") + url.search;
      const method = c.req.method.toUpperCase();
      let body: Uint8Array | undefined;
      if (method !== "GET" && method !== "HEAD") {
        body = new Uint8Array(await c.req.arrayBuffer());
        if (body.length > this.o.maxBodyBytes) return c.json({ error: { message: "request too large" } }, 413);
      }
      const headers: Record<string, string> = {};
      c.req.raw.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
      try {
        const res = await this.request(ref, { method, path, headers, body, signal: c.req.raw.signal });
        if (CARD_PATHS.has(m[2] ?? "") && res.ok) {
          const text = await res.text();
          try {
            return c.json(cardForProxy(JSON.parse(text) as Card, `${url.origin}/agents/${m[1]}`), 200);
          } catch {
            return new Response(text, { status: res.status, headers: res.headers });
          }
        }
        return res;
      } catch (e) {
        const err = e instanceof BridgeError ? e : new BridgeError(/unknown contact|not found/i.test((e as Error).message) ? 404 : 502, (e as Error).message);
        return errorResponse(err, body);
      }
    };
    app.all("/agents/:contact", tunnel);
    app.all("/agents/:contact/*", tunnel);
    return app;
  }
}

export class BridgeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A JSON-RPC call gets a JSON-RPC error (so A2A clients show the reason); anything else a JSON error. */
function errorResponse(e: BridgeError, body?: Uint8Array): Response {
  try {
    const req = body?.length ? (JSON.parse(Buffer.from(body).toString("utf8")) as { jsonrpc?: string; id?: unknown }) : undefined;
    if (req?.jsonrpc === "2.0") {
      return Response.json({ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32603, message: e.message, data: { whisper: true, status: e.status } } });
    }
  } catch {
    // not JSON
  }
  return Response.json({ error: { code: e.status, message: e.message } }, { status: e.status });
}
