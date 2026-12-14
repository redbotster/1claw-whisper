import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { equalBytes, utf8, WhisperError, type WhisperErrorCode } from "@1claw/whisper-core";
import { MessageTypes, type MessageQuery, type SendOptions, type StoredMessage, type Trust, type WhisperAgent } from "@1claw/whisper-sdk";

export interface ApiOptions {
  /** Bearer token callers must present. Required. */
  token: string;
  /** Longest a GET /v1/messages?wait= long-poll may block. Default 60 s. */
  maxWaitMs?: number;
}

const STATUS: Partial<Record<WhisperErrorCode, number>> = {
  MALFORMED: 400,
  BAD_CARD: 400,
  TOO_LARGE: 413,
  UNKNOWN_CONTACT: 404,
  UNKNOWN_GROUP: 404,
  NOT_A_MEMBER: 403,
  NOT_AN_ADMIN: 403,
  TRANSPORT: 502,
  TIMEOUT: 504,
};

const TRUST: Trust[] = ["unverified", "verified", "blocked"];

function sendOpts(b: Record<string, unknown>): SendOptions {
  return {
    thread: typeof b.thread === "string" ? b.thread : undefined,
    replyTo: typeof b.replyTo === "string" ? b.replyTo : undefined,
    ack: b.ack === true,
    waitForAck: b.waitForAck === true,
    ackTimeoutMs: typeof b.ackTimeoutMs === "number" ? Math.min(b.ackTimeoutMs, 120_000) : undefined,
    ttlMs: typeof b.ttlMs === "number" ? b.ttlMs : undefined,
  };
}

/** Accepts either {type, body} or the shorthand {text}. */
function typeAndBody(b: Record<string, unknown>): { type: string; body: unknown } {
  if (typeof b.text === "string") return { type: MessageTypes.Text, body: { text: b.text, format: b.format } };
  if (typeof b.type !== "string") throw new WhisperError("MALFORMED", "provide `text`, or `type` and `body`");
  return { type: b.type, body: b.body ?? null };
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

async function json(c: Context): Promise<Record<string, unknown>> {
  try {
    const v = await c.req.json();
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* fallthrough */
  }
  throw new WhisperError("MALFORMED", "request body must be a JSON object");
}

export const serializeMessage = (s: StoredMessage) => ({
  id: s.message.id,
  conversation: s.conversation,
  direction: s.direction,
  from: s.message.from,
  to: s.message.to,
  type: s.message.type,
  body: s.message.body,
  thread: s.message.thread,
  replyTo: s.message.replyTo,
  sentAt: s.message.ts,
  receivedAt: s.receivedAt,
  read: s.read,
  acked: s.acked,
  senderTrust: s.senderTrust,
});

export function createApi(agent: WhisperAgent, opts: ApiOptions): Hono {
  if (!opts.token || opts.token.length < 16) throw new Error("API token must be at least 16 characters");
  const expected = utf8(`Bearer ${opts.token}`);
  const maxWait = opts.maxWaitMs ?? 60_000;
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof WhisperError) return c.json({ error: { code: err.code, message: err.message } }, (STATUS[err.code] ?? 500) as 400);
    return c.json({ error: { code: "INTERNAL", message: "internal error" } }, 500);
  });

  app.get("/v1/health", (c) => c.json({ ok: true }));

  app.use("/v1/*", async (c, next) => {
    const got = utf8(c.req.header("authorization") ?? "");
    if (!equalBytes(got, expected)) return c.json({ error: { code: "UNAUTHORIZED", message: "missing or invalid bearer token" } }, 401);
    await next();
  });
  app.use("/v1/*", bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: { code: "TOO_LARGE", message: "body too large" } }, 413) }));

  // ---- identity
  app.get("/v1/me", (c) => c.json({ ...agent.status(), card: agent.card, cardString: agent.cardString }));

  // ---- contacts
  app.get("/v1/contacts", async (c) =>
    c.json({ contacts: (await agent.contacts()).map((x) => ({ id: x.card.id, name: x.card.name, alias: x.alias, trust: x.trust, meta: x.card.meta, lastSeenAt: x.lastSeenAt })) }),
  );
  app.post("/v1/contacts", async (c) => {
    const b = await json(c);
    const trust = TRUST.includes(b.trust as Trust) ? (b.trust as Trust) : undefined;
    const contact = await agent.addContact(b.card as string, { trust, alias: typeof b.alias === "string" ? b.alias : undefined });
    return c.json({ id: contact.card.id, name: contact.card.name, trust: contact.trust }, 201);
  });
  app.patch("/v1/contacts/:id", async (c) => {
    const b = await json(c);
    if (!TRUST.includes(b.trust as Trust)) throw new WhisperError("MALFORMED", "trust must be unverified, verified or blocked");
    const contact = await agent.setTrust(c.req.param("id"), b.trust as Trust);
    return c.json({ id: contact.card.id, trust: contact.trust });
  });
  app.delete("/v1/contacts/:id", async (c) => {
    await agent.removeContact(c.req.param("id"));
    return c.body(null, 204);
  });

  // ---- direct messages
  app.post("/v1/messages", async (c) => {
    const b = await json(c);
    if (typeof b.to !== "string") throw new WhisperError("MALFORMED", "`to` (agent id, alias or name) is required");
    const { type, body } = typeAndBody(b);
    return c.json(await agent.send(b.to, type, body, sendOpts(b)), 201);
  });

  app.get("/v1/messages", async (c) => {
    const q = c.req.query();
    const query: MessageQuery = {
      conversation: q.conversation,
      since: q.since ? Number(q.since) : undefined,
      unreadOnly: q.unread === "true",
      type: q.type,
      thread: q.thread,
      limit: q.limit ? Math.min(Number(q.limit), 1000) : 100,
      markRead: q.markRead === "true",
    };
    const wait = q.wait ? Math.min(Number(q.wait), maxWait) : 0;
    const list = wait > 0 ? await agent.waitForMessages({ ...query, timeoutMs: wait }) : await agent.messages(query);
    return c.json({ messages: list.map(serializeMessage) });
  });

  app.post("/v1/messages/read", async (c) => {
    await agent.markRead(strings((await json(c)).ids));
    return c.body(null, 204);
  });

  // ---- groups
  app.get("/v1/groups", async (c) => c.json({ groups: await agent.groups() }));
  app.post("/v1/groups", async (c) => {
    const b = await json(c);
    if (typeof b.name !== "string" || !b.name) throw new WhisperError("MALFORMED", "`name` is required");
    return c.json(await agent.createGroup(b.name, strings(b.members), { admins: strings(b.admins) }), 201);
  });
  app.get("/v1/groups/:id", async (c) => {
    const g = await agent.group(c.req.param("id"));
    if (!g) throw new WhisperError("UNKNOWN_GROUP", "unknown group");
    return c.json(g);
  });
  app.post("/v1/groups/:id/messages", async (c) => {
    const b = await json(c);
    const { type, body } = typeAndBody(b);
    return c.json(await agent.sendGroup(c.req.param("id"), type, body, sendOpts(b)), 201);
  });
  app.post("/v1/groups/:id/members", async (c) => {
    const b = await json(c);
    const id = c.req.param("id");
    let info = await agent.group(id);
    if (strings(b.add).length) info = await agent.addMembers(id, strings(b.add));
    if (strings(b.remove).length) info = await agent.removeMembers(id, strings(b.remove));
    return c.json(info);
  });
  app.post("/v1/groups/:id/rotate", async (c) => c.json(await agent.rotateGroupKey(c.req.param("id"))));
  app.delete("/v1/groups/:id", async (c) => {
    await agent.leaveGroup(c.req.param("id"));
    return c.body(null, 204);
  });

  // ---- live events (Server-Sent Events)
  app.get("/v1/events", (c) =>
    streamSSE(c, async (stream) => {
      const offs = [
        agent.on("message", (m) => void stream.writeSSE({ event: "message", id: m.message.id, data: JSON.stringify(serializeMessage(m)) })),
        agent.on("ack", (a) => void stream.writeSSE({ event: "ack", data: JSON.stringify(a) })),
        agent.on("group", (g, change) => void stream.writeSSE({ event: "group", data: JSON.stringify({ change, group: g }) })),
      ];
      const ping = setInterval(() => void stream.writeSSE({ event: "ping", data: String(Date.now()) }), 15_000);
      await new Promise<void>((resolve) => stream.onAbort(resolve));
      clearInterval(ping);
      for (const off of offs) off();
    }),
  );

  return app;
}
