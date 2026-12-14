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
