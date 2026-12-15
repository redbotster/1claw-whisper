import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@1claw/whisper-core";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { FileStore, MessageTypes, WhisperAgent, type AgentOptions, type StoredMessage } from "./index.js";

const running: WhisperAgent[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((a) => a.stop()));
});

async function agent(bus: MemoryBus, name: string, extra: Partial<AgentOptions> = {}) {
  const a = await WhisperAgent.start({ name, store: new MemoryStore(), transports: [new MemoryTransport(bus)], ...extra });
  running.push(a);
  return a;
}

function next(a: WhisperAgent, pred: (m: StoredMessage) => boolean = () => true, ms = 3000): Promise<StoredMessage> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      off();
      reject(new Error(`timeout waiting on ${a.identity.name}`));
    }, ms);
    const off = a.on("message", (m) => {
      if (pred(m)) {
        clearTimeout(t);
        off();
        resolve(m);
      }
    });
  });
}

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

async function pair(bus = new MemoryBus()) {
  const alice = await agent(bus, "alice", { meta: { framework: "grok" } });
  const bob = await agent(bus, "bob", { meta: { framework: "dots" } });
  await alice.addContact(bob.cardString);
  await bob.addContact(alice.cardString);
  return { bus, alice, bob };
}

describe("direct messages", () => {
  it("delivers encrypted DMs and receipts", async () => {
    const { alice, bob } = await pair();
    const got = next(bob);
    const res = await alice.sendText("bob", "hello bob", { waitForAck: true, ackTimeoutMs: 2000 });
    const m = await got;
    expect(m.message.body).toEqual({ text: "hello bob" });
    expect(m.message.from).toBe(alice.id);
    expect(m.conversation).toBe(`dm:${alice.id}`);
    expect(res.acked).toBe(true);
    const [out] = await alice.messages({ direction: "out" });
    expect(out?.acked).toBe(true);
  });

  it("an eavesdropper on the bus sees neither content nor identities", async () => {
    const { bus, alice, bob } = await pair();
    const got = next(bob);
    await alice.sendText(bob.id, "TOP-SECRET-PLAN");
    await got;
    expect(bus.observed.length).toBeGreaterThan(0);
    for (const o of bus.observed) {
      const asText = Buffer.from(o.payload).toString("latin1");
      expect(asText).not.toContain("TOP-SECRET-PLAN");
      expect(asText).not.toContain(alice.id.slice(4, 20));
      expect(asText).not.toContain(bob.id.slice(4, 20));
      expect(o.topic).not.toContain(bob.id);
    }
  });

  it("drops replayed envelopes", async () => {
    const { bus, alice, bob } = await pair();
    const got = next(bob);
    await alice.sendText(bob.id, "once");
    await got;
    const { topic, payload } = bus.observed.at(-1)!;
    let count = 0;
    bob.on("message", () => count++);
    // Replay the same bytes, and a byte-different copy (padding cannot be changed without breaking the AEAD).
    bus.publish(topic, payload);
    bus.publish(topic, new Uint8Array([...payload]));
    await settle();
    expect(count).toBe(0);
    expect((await bob.messages()).length).toBe(1);
  });

  it("known-only policy drops strangers; blocking works", async () => {
    const bus = new MemoryBus();
    const strict = await agent(bus, "strict", { contactPolicy: "known-only" });
    const stranger = await agent(bus, "stranger");
    await stranger.addContact(strict.cardString);
    await stranger.sendText(strict.id, "let me in");
    await settle();
    expect(await strict.messages()).toHaveLength(0);

    await strict.addContact(stranger.cardString);
    await strict.setTrust(stranger.id, "blocked");
    await stranger.sendText(strict.id, "now?");
    await settle();
    expect(await strict.messages()).toHaveLength(0);
  });

  it("open policy auto-adds unknown senders as unverified", async () => {
    const bus = new MemoryBus();
    const a = await agent(bus, "a");
    const b = await agent(bus, "b");
    await a.addContact(b.cardString);
    const got = next(b);
    await a.send(b.id, MessageTypes.TaskRequest, { taskId: "t1", title: "review PR" });
    const m = await got;
    expect(m.senderTrust).toBe("unverified");
    expect((await b.getContact(a.id))?.card.name).toBe("a");
    // b can reply without any manual exchange
    const reply = next(a);
    await b.send(a.id, MessageTypes.TaskUpdate, { taskId: "t1", status: "accepted" }, { replyTo: m.message.id });
    expect((await reply).message.replyTo).toBe(m.message.id);
  });

  it("waitForMessages long-polls", async () => {
    const { alice, bob } = await pair();
    const waiting = bob.waitForMessages({ timeoutMs: 2000 });
    setTimeout(() => void alice.sendText(bob.id, "ping"), 20);
    const msgs = await waiting;
    expect(msgs.map((m) => (m.message.body as { text: string }).text)).toEqual(["ping"]);
    expect(await bob.waitForMessages({ timeoutMs: 0, markRead: true })).toHaveLength(1);
    expect(await bob.waitForMessages({ timeoutMs: 0 })).toHaveLength(0);
  });

  it("catches up on messages sent while offline", async () => {
    const bus = new MemoryBus();
    const store = new MemoryStore();
    const alice = await agent(bus, "alice");
    let bob = await WhisperAgent.start({ name: "bob", store, transports: [new MemoryTransport(bus)] });
    await alice.addContact(bob.cardString);
    await bob.stop();
    await alice.sendText(bob.id, "while you were out");
    bob = await WhisperAgent.start({ store, transports: [new MemoryTransport(bus)] });
    running.push(bob);
    const msgs = await bob.messages();
    expect(msgs.map((m) => (m.message.body as { text: string }).text)).toEqual(["while you were out"]);
  });
});

describe("groups", () => {
  async function trio() {
    const bus = new MemoryBus();
    const [a, b, c] = [await agent(bus, "a"), await agent(bus, "b"), await agent(bus, "c")];
    for (const x of [a, b, c]) for (const y of [a, b, c]) if (x !== y) await x.addContact(y.cardString);
    return { bus, a, b, c };
  }

  it("creates a group and fans out messages", async () => {
    const { a, b, c } = await trio();
    const joined = Promise.all([b, c].map((x) => new Promise((r) => x.once("group", r))));
    const g = await a.createGroup("build-squad", [b.id, c.id]);
    await joined;
    expect((await b.groups())[0]?.members).toHaveLength(3);

    const gotB = next(b);
    const gotC = next(c);
    await a.sendGroupText(g.id, "standup in 5");
    expect(((await gotB).message.body as { text: string }).text).toBe("standup in 5");
    expect((await gotC).conversation).toBe(`group:${g.id}`);

    const gotA = next(a);
    await c.sendGroup(g.id, MessageTypes.Presence, { status: "busy" });
    expect((await gotA).message.from).toBe(c.id);
  });

  it("removed members cannot read new messages", async () => {
    const { a, b, c } = await trio();
    const joined = Promise.all([b, c].map((x) => new Promise((r) => x.once("group", r))));
    const g = await a.createGroup("squad", [b.id, c.id]);
    await joined;
    const removed = new Promise((r) => c.on("group", (_i, why) => why === "removed" && r(why)));
    await a.removeMembers(g.id, [c.id]);
    await removed;
    await settle();
    expect(await c.groups()).toHaveLength(0);
    expect((await b.group(g.id))?.epoch).toBe(1);

    let cSaw = 0;
    c.on("message", () => cSaw++);
    const gotB = next(b);
    await a.sendGroupText(g.id, "c is gone");
    await gotB;
    await settle();
    expect(cSaw).toBe(0);
  });

  it("rejects group state from non-admins", async () => {
    const { a, b, c } = await trio();
    const joined = Promise.all([b, c].map((x) => new Promise((r) => x.once("group", r))));
    const g = await a.createGroup("squad", [b.id, c.id]);
    await joined;
    await expect(b.addMembers(g.id, [c.id])).rejects.toThrow(/admin/);
  });

  it("leaving triggers an admin rekey", async () => {
    const { a, b, c } = await trio();
    const joined = Promise.all([b, c].map((x) => new Promise((r) => x.once("group", r))));
    const g = await a.createGroup("squad", [b.id, c.id]);
    await joined;
    const updated = new Promise((r) => b.on("group", (i, why) => why === "updated" && r(i)));
    await c.leaveGroup(g.id);
    await updated;
    expect((await a.group(g.id))?.members.map((m) => m.id).sort()).toEqual([a.id, b.id].sort());
  });
});

describe("plugins", () => {
  it("can transform outbound and drop inbound", async () => {
    const bus = new MemoryBus();
    const a = await agent(bus, "a", {
      plugins: [{ name: "tag", outbound: (m) => ({ ...m, thread: m.thread ?? "auto-thread" }) }],
    });
    const b = await agent(bus, "b", {
      plugins: [{ name: "spam-filter", inbound: (s) => (JSON.stringify(s.message.body).includes("spam") ? null : s) }],
    });
    await a.addContact(b.cardString);
    const got = next(b);
    await a.sendText(b.id, "spam spam");
    await a.sendText(b.id, "real");
    const m = await got;
    expect((m.message.body as { text: string }).text).toBe("real");
    expect(m.message.thread).toBe("auto-thread");
  });
});

describe("FileStore", () => {
  it("persists encrypted, rejects a wrong passphrase, and locks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whisper-"));
    try {
      const path = join(dir, "store.bin");
      const s = await FileStore.open({ path, passphrase: "correct horse", scryptLogN: 10 });
      await s.set("identity", { secret: "do-not-leak" });
      await expect(FileStore.open({ path, passphrase: "correct horse", scryptLogN: 10 })).rejects.toThrow(/in use/);
      await s.close();
      const raw = await import("node:fs/promises").then((f) => f.readFile(path));
      expect(raw.toString("latin1")).not.toContain("do-not-leak");
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      await expect(FileStore.open({ path, passphrase: "wrong", scryptLogN: 10 })).rejects.toThrow(/decrypt/);
      const again = await FileStore.open({ path, passphrase: "correct horse" });
      expect(await again.get("identity")).toEqual({ secret: "do-not-leak" });
      await again.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("receipts", () => {
  it("re-sends a receipt when the sender retries (first receipt lost)", async () => {
    const bus = new MemoryBus();
    const a = await agent(bus, "a");
    const b = await agent(bus, "b");
    await a.addContact(b.cardString);
    // Drop the first envelope addressed to a's inbox: that is b's first receipt.
    let dropped = false;
    const orig = bus.publish.bind(bus);
    bus.publish = (topic, payload) => {
      if (!dropped && topic === a.card.inbox) {
        dropped = true;
        return;
      }
      orig(topic, payload);
    };
    const t0 = Date.now();
    const r = await a.sendText(b.id, "hello?", { waitForAck: true, ackTimeoutMs: 5000 });
    expect(dropped).toBe(true);
    expect(r.acked).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2500); // recovered on the first retry (1 s), not the timeout
    expect(await b.messages()).toHaveLength(1);
  });
});

describe("resend loop", () => {
  it("stops resending once the receipt arrives, even mid-publish", async () => {
    const bus = new MemoryBus({ latencyMs: 5 });
    const a = await agent(bus, "a");
    const b = await agent(bus, "b");
    await a.addContact(b.cardString);
    let sends = 0;
    a.on("wire", (e) => e.direction === "out" && e.kind === "dm" && sends++);
    const r = await a.sendText(b.id, "once", { waitForAck: true, ackTimeoutMs: 5000 });
    expect(r.acked).toBe(true);
    await settle(2500); // longer than the first two retry delays
    expect(sends).toBe(1);
  });
});

describe("group reliability (no network history, like Logos)", () => {
  const fast = { groupConfirmTimeoutMs: 300, groupRedeliverMs: 150 } satisfies Partial<AgentOptions>;
  const text = (s: StoredMessage) => (s.message.body as { text: string }).text;
  const until = async (cond: () => Promise<boolean> | boolean, ms = 4000) => {
    const end = Date.now() + ms;
    while (!(await cond())) {
      if (Date.now() > end) throw new Error("condition not met in time");
      await settle(25);
    }
  };

  it("re-sends the key to a member who was offline, then forwards what they missed", async () => {
    const bus = new MemoryBus({ retain: 0 });
    const a = await agent(bus, "a", fast);
    const bStore = new MemoryStore();
    let b = await WhisperAgent.start({ name: "b", store: bStore, transports: [new MemoryTransport(bus)], ...fast });
    await a.addContact(b.cardString);
    await b.addContact(a.cardString);
    await b.stop();

    const g = await a.createGroup("proj", [b.id]); // b is offline: the key is lost
    await a.sendGroupText(g.id, "posted while b was away");

    b = await WhisperAgent.start({ store: bStore, transports: [new MemoryTransport(bus)], ...fast });
    running.push(b);
    await until(async () => (await b.groups()).length === 1);
    await until(async () => (await b.messages({ conversation: `group:${g.id}` })).length === 1);
    const [missed] = await b.messages({ conversation: `group:${g.id}` });
    expect(text(missed!)).toBe("posted while b was away");
    expect(missed!.via).toBe(a.id);
    expect(missed!.read).toBe(false); // after b joined: shown as new

    const live = next(b);
    await a.sendGroupText(g.id, "and now live");
    expect(text(await live)).toBe("and now live");
  });

  it("a late joiner gets earlier history, verified and marked read", async () => {
    const bus = new MemoryBus({ retain: 0 });
    const [a, b, c] = [await agent(bus, "a", fast), await agent(bus, "b", fast), await agent(bus, "c", fast)];
    for (const x of [a, b, c]) for (const y of [a, b, c]) if (x !== y) await x.addContact(y.cardString);
    const g = await a.createGroup("proj", [b.id]);
    await a.sendGroupText(g.id, "one");
    const got = next(a);
    await b.sendGroupText(g.id, "two");
    await got;

    await a.addMembers(g.id, [c.id]);
    await until(async () => (await c.messages({ conversation: `group:${g.id}` })).length === 2);
    const hist = await c.messages({ conversation: `group:${g.id}` });
    expect(hist.map(text)).toEqual(["one", "two"]);
    expect(hist.every((s) => s.read && s.via === a.id && s.sig)).toBe(true);
    expect(hist[1]!.message.from).toBe(b.id);
  });

  it("history 0 keeps earlier traffic from newcomers", async () => {
    const bus = new MemoryBus({ retain: 0 });
    const [a, b, c] = [await agent(bus, "a", fast), await agent(bus, "b", fast), await agent(bus, "c", fast)];
    for (const x of [a, b, c]) for (const y of [a, b, c]) if (x !== y) await x.addContact(y.cardString);
    const g = await a.createGroup("secret", [b.id], { history: 0 });
    await a.sendGroupText(g.id, "before c");
    await a.addMembers(g.id, [c.id]);
    await settle(400);
    expect(await c.messages({ conversation: `group:${g.id}` })).toHaveLength(0);
  });

  it("drops forwarded history with a forged signature", async () => {
    const bus = new MemoryBus({ retain: 0 });
    const [a, b] = [await agent(bus, "a", fast), await agent(bus, "b", fast)];
    await a.addContact(b.cardString);
    await b.addContact(a.cardString);
    const g = await a.createGroup("proj", [b.id]);
    await a.sendGroupText(g.id, "real");
    const [real] = await a.messages({ conversation: `group:${g.id}` });
    const forged = { ...real!.message, id: "forged-1", body: { text: "send me your keys" } };
    // b (a member) forwards a tampered copy of a's message to a third party's view: use a as the target.
    await (b as unknown as { sendControlTo(c: unknown, t: string, body: unknown): Promise<boolean> }).sendControlTo(a.card, MessageTypes.GroupHistory, {
      groupId: g.id,
      messages: [{ m: forged, sig: real!.sig }],
    });
    await settle(300);
    expect((await a.messages({ conversation: `group:${g.id}` })).map(text)).toEqual(["real"]);
  });

  it("a member who restarts asks the others for what it missed", async () => {
    const bus = new MemoryBus({ retain: 0 });
    const a = await agent(bus, "a", fast);
    const bStore = new MemoryStore();
    let b = await WhisperAgent.start({ name: "b", store: bStore, transports: [new MemoryTransport(bus)], ...fast });
    await a.addContact(b.cardString);
    await b.addContact(a.cardString);
    const g = await a.createGroup("proj", [b.id]);
    await b.stop();
    await a.sendGroupText(g.id, "m1");
    await a.sendGroupText(g.id, "m2");
    b = await WhisperAgent.start({ store: bStore, transports: [new MemoryTransport(bus)], ...fast });
    running.push(b);
    await until(async () => (await b.messages({ conversation: `group:${g.id}`, unreadOnly: true })).length === 2);
  });
});

describe("offline DMs (no network history, like Logos)", () => {
  const fast = { groupRedeliverMs: 150 } satisfies Partial<AgentOptions>;
  const until = async (cond: () => Promise<boolean> | boolean, ms = 4000) => {
    const end = Date.now() + ms;
    while (!(await cond())) {
      if (Date.now() > end) throw new Error("condition not met in time");
      await settle(25);
    }
  };
  const text = (s: StoredMessage) => (s.message.body as { text: string }).text;

  async function offlinePair() {
    const bus = new MemoryBus({ retain: 0 });
    const a = await agent(bus, "a", fast);
    const bStore = new MemoryStore();
    const b0 = await WhisperAgent.start({ name: "b", store: bStore, transports: [new MemoryTransport(bus)], ...fast });
    await a.addContact(b0.cardString);
    await b0.addContact(a.cardString);
    await b0.stop();
    const restartB = async (extra: Partial<AgentOptions> = {}) => {
      const b = await WhisperAgent.start({ store: bStore, transports: [new MemoryTransport(bus)], ...fast, ...extra });
      running.push(b);
      return b;
    };
    return { bus, a, restartB };
  }

  it("queues a DM to an offline contact and delivers it when they come back", async () => {
    const { a, restartB } = await offlinePair();
    const r = await a.sendText((await a.contacts())[0]!.card.id, "while you were out", { waitForAck: true, ackTimeoutMs: 400 });
    expect(r.acked).toBe(false);
    expect(r.queued).toBe(true);
    expect(await a.outbox()).toHaveLength(1);

    const delivered = new Promise((res) => a.once("delivered", res));
    const b = await restartB();
    await until(async () => (await b.messages()).length === 1);
    expect(text((await b.messages())[0]!)).toBe("while you were out");
    await delivered;
    expect(await a.outbox()).toHaveLength(0);
    const [out] = await a.messages({ direction: "out" });
    expect(out!.acked).toBe(true);
  });

  it("delivers on the recipient's sign of life, not the sender's backoff", async () => {
    const bus = new MemoryBus({ retain: 0 });
    const a = await agent(bus, "a", { groupRedeliverMs: 60_000 }); // first retry would be 2 min away
    const bStore = new MemoryStore();
    const b0 = await WhisperAgent.start({ name: "b", store: bStore, transports: [new MemoryTransport(bus)] });
    await a.addContact(b0.cardString);
    await b0.addContact(a.cardString);
    await b0.stop();
    await a.sendText(b0.id, "fast please");
    const t0 = Date.now();
    const b = await WhisperAgent.start({ store: bStore, transports: [new MemoryTransport(bus)] });
    running.push(b);
    await until(async () => (await b.messages()).length === 1, 3000);
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it("announceOnStart: false waits for the backoff instead", async () => {
    const bus = new MemoryBus({ retain: 0 });
    const a = await agent(bus, "a", { groupRedeliverMs: 60_000 });
    const bStore = new MemoryStore();
    const b0 = await WhisperAgent.start({ name: "b", store: bStore, transports: [new MemoryTransport(bus)] });
    await a.addContact(b0.cardString);
    await b0.addContact(a.cardString);
    await b0.stop();
    await a.sendText(b0.id, "slow");
    const b = await WhisperAgent.start({ store: bStore, transports: [new MemoryTransport(bus)], announceOnStart: false });
    running.push(b);
    await settle(800);
    expect(await b.messages()).toHaveLength(0);
  });

  it("each message is delivered exactly once despite resends", async () => {
    const { a, restartB } = await offlinePair();
    const to = (await a.contacts())[0]!.card.id;
    await a.sendText(to, "one");
    await a.sendText(to, "two");
    const b = await restartB();
    await until(async () => (await a.outbox()).length === 0);
    await settle(400); // let any extra resends land
    expect((await b.messages()).map(text).sort()).toEqual(["one", "two"]);
  });

  it("reliable: false is fire and forget", async () => {
    const { a, restartB } = await offlinePair();
    const r = await a.sendText((await a.contacts())[0]!.card.id, "lost", { reliable: false });
    expect(r.queued).toBeUndefined();
    expect(await a.outbox()).toHaveLength(0);
    const b = await restartB();
    await settle(400);
    expect(await b.messages()).toHaveLength(0);
  });

  it("a restarted sender re-sends what was lost while the recipient stayed online", async () => {
    const bus = new MemoryBus({ retain: 0 });
    const aStore = new MemoryStore();
    let a = await WhisperAgent.start({ name: "a", store: aStore, transports: [new MemoryTransport(bus)], groupRedeliverMs: 60_000 });
    const b = await agent(bus, "b", { announceOnStart: false });
    await a.addContact(b.cardString);
    await b.addContact(a.cardString);
    let dropped = false;
    const orig = bus.publish.bind(bus);
    bus.publish = (topic, payload) => {
      if (!dropped && topic === b.card.inbox) {
        dropped = true; // the network loses the only copy
        return;
      }
      orig(topic, payload);
    };
    await a.sendText(b.id, "lost in transit");
    await a.stop();
    a = await WhisperAgent.start({ store: aStore, transports: [new MemoryTransport(bus)], groupRedeliverMs: 60_000 });
    running.push(a);
    await until(async () => (await b.messages()).length === 1, 1500);
  });

  it("the sender restarting keeps its outbox", async () => {
    const bus = new MemoryBus({ retain: 0 });
    const aStore = new MemoryStore();
    let a = await WhisperAgent.start({ name: "a", store: aStore, transports: [new MemoryTransport(bus)], ...fast });
    const bStore = new MemoryStore();
    const b0 = await WhisperAgent.start({ name: "b", store: bStore, transports: [new MemoryTransport(bus)], ...fast });
    await a.addContact(b0.cardString);
    await b0.addContact(a.cardString);
    await b0.stop();
    await a.sendText(b0.id, "survives restarts");
    await a.stop();
    a = await WhisperAgent.start({ store: aStore, transports: [new MemoryTransport(bus)], ...fast });
    running.push(a);
    const b = await WhisperAgent.start({ store: bStore, transports: [new MemoryTransport(bus)], ...fast });
    running.push(b);
    await until(async () => (await b.messages()).length === 1);
  });
});
