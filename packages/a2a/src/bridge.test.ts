import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { MemoryStore } from "@1claw/whisper-core";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { WhisperAgent } from "@1claw/whisper-sdk";
import { Role, TaskState, type Task } from "@a2a-js/sdk";
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory, RestTransportFactory } from "@a2a-js/sdk/client";
import { A2ABridge, cardForTunnel, exposedTarget } from "./bridge.js";
import { startEchoAgent } from "./echo.fixture.js";
import { a2aCard, a2aSend, a2aTask, bridgeFor } from "./client.js";

const TOKEN = "bridge-token-0123456789";
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});


const echoAgent = () => startEchoAgent(cleanup);

async function setup(o: { trustCaller?: "verified" | "unverified"; acceptTimeoutMs?: number } = {}) {
  const bus = new MemoryBus();
  const mk = async (name: string) => {
    const a = await WhisperAgent.start({ name, store: new MemoryStore(), transports: [new MemoryTransport(bus)] });
    cleanup.push(() => a.stop());
    return a;
  };
  const [caller, owner, silent] = [await mk("caller"), await mk("owner"), await mk("silent")];
  await caller.addContact(owner.cardString, { trust: "verified" });
  await caller.addContact(silent.cardString, { trust: "verified" });
  await owner.addContact(caller.cardString, { trust: o.trustCaller ?? "verified" });
  const agentUrl = await echoAgent();
  const exposing = new A2ABridge(owner, { token: TOKEN, expose: { url: `${agentUrl}/a2a` } }).start();
  const calling = new A2ABridge(caller, { token: TOKEN, acceptTimeoutMs: o.acceptTimeoutMs ?? 5000 }).start();
  cleanup.push(() => (exposing.stop(), calling.stop()));
  const server = await new Promise<ReturnType<typeof serve>>((r) => {
    const s = serve({ fetch: calling.app().fetch, hostname: "127.0.0.1", port: 0 }, () => r(s));
  });
  cleanup.push(() => new Promise((r) => server.close(r)));
  const proxy = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const authed: typeof fetch = (input, init) => {
    const h = new Headers(init?.headers);
    h.set("authorization", `Bearer ${TOKEN}`);
    return fetch(input, { ...init, headers: h });
  };
  const client = (binding: "JSONRPC" | "HTTP+JSON") =>
    new ClientFactory({
      transports: [new JsonRpcTransportFactory({ fetchImpl: authed }), new RestTransportFactory({ fetchImpl: authed })],
      cardResolver: new DefaultAgentCardResolver({ fetchImpl: authed }),
      preferredTransports: [binding],
    }).createFromUrl(`${proxy}/agents/owner/`);
  return { proxy, authed, client, agentUrl };
}

const msg = (t: string) => ({
  tenant: "",
  message: { messageId: crypto.randomUUID(), contextId: "", taskId: "", role: Role.ROLE_USER, parts: [{ content: { $case: "text" as const, value: t }, metadata: undefined, filename: "", mediaType: "text/plain" }], metadata: {}, extensions: [], referenceTaskIds: [] },
  configuration: undefined,
  metadata: {},
});
const artifactText = (t: Task) => t.artifacts.flatMap((a) => a.parts).map((p) => (p.content?.$case === "text" ? p.content.value : "")).join("");

describe("A2A over Whisper", () => {
  it("serves the remote agent's card, rewritten to point at the proxy", async () => {
    const { proxy, authed } = await setup();
    const card = (await (await authed(`${proxy}/agents/owner/.well-known/agent-card.json`)).json()) as Record<string, any>;
    expect(card.name).toBe("Echo");
    expect(card.supportedInterfaces.map((i: { url: string; protocolBinding: string }) => [i.protocolBinding, i.url])).toEqual([
      ["JSONRPC", `${proxy}/agents/owner/a2a/jsonrpc`],
      ["HTTP+JSON", `${proxy}/agents/owner/a2a/rest`],
    ]);
    expect(card.capabilities.pushNotifications).toBe(false);
    expect(card.signatures).toBeUndefined();
  });

  it("works with Google's A2A client over JSON-RPC and HTTP+JSON, blocking and streaming", async () => {
    const { client } = await setup();
    for (const binding of ["JSONRPC", "HTTP+JSON"] as const) {
      const c = await client(binding);
      const task = (await c.sendMessage(msg(`hi over ${binding}`))) as Task;
      expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(artifactText(task)).toBe(`echo: hi over ${binding}`);
      expect((await c.getTask({ tenant: "", id: task.id, historyLength: undefined })).id).toBe(task.id);

      const events = [];
      for await (const e of c.sendMessageStream(msg("streamed"))) events.push(e.payload?.$case);
      expect(events[0]).toBe("task");
      expect(events).toContain("artifactUpdate");
      expect(events.at(-1)).toBe("statusUpdate");
    }
  });

  it("carries bodies larger than one Whisper message both ways", async () => {
    const { client } = await setup();
    const c = await client("JSONRPC");
    const big = "y".repeat(90_000); // over one message (60 KiB), under Express's 100 KB default limit
    const t1 = (await c.sendMessage(msg(big))) as Task;
    expect(artifactText(t1)).toBe(`echo: ${big}`);
    const t2 = (await c.sendMessage(msg("big:500000"))) as Task;
    expect(artifactText(t2).length).toBe(500_000);
  }, 30_000);

  it("refuses callers the owner hasn't verified, with a reason the A2A client shows", async () => {
    const { client } = await setup({ trustCaller: "unverified" });
    await expect(client("JSONRPC")).rejects.toThrow(/403|not allowed/);
  });

  it("requires the token, and reports an agent that doesn't answer", async () => {
    const { proxy, authed } = await setup({ acceptTimeoutMs: 800 });
    expect((await fetch(`${proxy}/agents`)).status).toBe(401);
    const list = (await (await authed(`${proxy}/agents`)).json()) as { agents: Array<{ name: string; url: string }> };
    expect(list.agents.map((a) => a.name).sort()).toEqual(["owner", "silent"]);
    expect(list.agents.find((a) => a.name === "owner")?.url).toBe(`${proxy}/agents/owner/`);
    const r = await authed(`${proxy}/agents/silent/a2a/jsonrpc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "SendMessage", params: {} }) });
    const j = (await r.json()) as { id: number; error: { message: string } };
    expect(j.id).toBe(7);
    expect(j.error.message).toMatch(/didn't answer over Whisper/);
    expect((await authed(`${proxy}/agents/nobody/x`)).status).toBe(404);
  });

  it("only reaches the exposed agent's own paths", async () => {
    const { proxy, authed } = await setup();
    for (const p of ["/secret", "/a2a/../secret", "/a2a/%2e%2e/secret", "//evil.example/a2a"]) {
      const r = await authed(`${proxy}/agents/owner${p}`);
      expect(r.status, p).not.toBe(200);
    }
    const base = new URL("http://127.0.0.1:9/a2a");
    expect(exposedTarget(base, "/a2a/jsonrpc")?.href).toBe("http://127.0.0.1:9/a2a/jsonrpc");
    expect(exposedTarget(base, "/.well-known/agent-card.json")).toBeDefined();
    expect(exposedTarget(base, "/a2abc")).toBeUndefined();
    expect(exposedTarget(base, "/a2a/../admin")).toBeUndefined();
    expect(exposedTarget(base, "//other.host/a2a")).toBeUndefined();
    expect(exposedTarget(base, "http://other.host/a2a")).toBeUndefined();
  });

  it("rewrites v0.3 cards too, dropping interfaces on other servers", () => {
    const c = cardForTunnel(
      { url: "http://localhost:9/a2a/v1", preferredTransport: "GRPC", additionalInterfaces: [{ url: "http://127.0.0.1:9/a2a/v1", transport: "JSONRPC" }, { url: "https://elsewhere.example/a2a", transport: "JSONRPC" }, { url: "localhost:10", transport: "GRPC" }], security: [{ oauth: [] }], securitySchemes: { oauth: {} } },
      new URL("http://127.0.0.1:9/a2a"),
    );
    expect(c).toEqual({ url: "/a2a/v1", preferredTransport: "JSONRPC", additionalInterfaces: [{ url: "/a2a/v1", transport: "JSONRPC" }], security: [], securitySchemes: {} });
  });

  it("calls a contact's agent from code with Google's client over the tunnel, and finds who exposes one", async () => {
    const bus = new MemoryBus();
    const mk = async (name: string) => {
      const a = await WhisperAgent.start({ name, store: new MemoryStore(), transports: [new MemoryTransport(bus)] });
      cleanup.push(() => a.stop());
      return a;
    };
    const [me, owner, plain] = [await mk("me"), await mk("owner"), await mk("plain")];
    for (const [x, y] of [[me, owner], [owner, me], [me, plain], [plain, me]] as const) await x.addContact(y.cardString, { trust: "verified" });
    const agentUrl = await echoAgent();
    const exposing = bridgeFor(owner);
    exposing.setExpose({ url: `${agentUrl}/a2a` });
    bridgeFor(plain); // a bridge that exposes nothing answers at once
    const mine = bridgeFor(me);
    cleanup.push(() => [mine, exposing, bridgeFor(plain)].forEach((b) => b.stop()));
    expect(bridgeFor(me)).toBe(mine);
    expect(() => new A2ABridge(me, { token: null }).start()).toThrow(/already/);
    const calls: string[] = [];
    exposing.onCall((c) => calls.push(`${c.direction} ${c.method} ${c.path} ${c.status}`));

    expect((await a2aCard(mine, "owner"))?.name).toBe("Echo");
    const t0 = Date.now();
    expect(await a2aCard(mine, "plain")).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(2000);

    const r = await a2aSend(mine, "owner", { text: "from code" });
    expect(r).toMatchObject({ state: "completed", pending: false, artifacts: ["reply: echo: from code"] });
    expect((await a2aTask(mine, "owner", r.taskId!)).state).toBe("completed");
    expect(calls).toContain("in POST /a2a/jsonrpc 200");
  });

  it("an allow list matches the names you gave contacts, never the name a card claims", async () => {
    const bus = new MemoryBus();
    const mk = async (name: string) => {
      const a = await WhisperAgent.start({ name, store: new MemoryStore(), transports: [new MemoryTransport(bus)] });
      cleanup.push(() => a.stop());
      return a;
    };
    const [owner, real, fake] = [await mk("owner"), await mk("lead"), await mk("lead")];
    const exposing = bridgeFor(owner);
    exposing.setExpose({ url: `${await echoAgent()}/a2a`, allow: ["lead"] });
    await owner.addContact(real.cardString, { alias: "lead", trust: "verified" });
    await owner.addContact(fake.cardString, { trust: "verified" }); // calls itself "lead", but we never named it
    for (const x of [real, fake]) await x.addContact(owner.cardString, { alias: "owner", trust: "verified" });
    const [rb, fb] = [bridgeFor(real), bridgeFor(fake)];
    cleanup.push(() => [exposing, rb, fb].forEach((b) => b.stop()));
    expect((await a2aSend(rb, "owner", { text: "ok" })).state).toBe("completed");
    await expect(a2aSend(fb, "owner", { text: "let me in" })).rejects.toThrow(/403|not allowed/);
  });

  it("polls agents that can't stream, and hands back a task that outlasts the wait", async () => {
    const bus = new MemoryBus();
    const mk = async (name: string) => {
      const a = await WhisperAgent.start({ name, store: new MemoryStore(), transports: [new MemoryTransport(bus)] });
      cleanup.push(() => a.stop());
      return a;
    };
    const [me, s1, s2] = [await mk("me"), await mk("s1"), await mk("s2")];
    for (const x of [s1, s2]) {
      await me.addContact(x.cardString, { trust: "verified" });
      await x.addContact(me.cardString, { trust: "verified" });
    }
    const [b1, b2, mine] = [bridgeFor(s1), bridgeFor(s2), bridgeFor(me)];
    cleanup.push(() => [b1, b2, mine].forEach((b) => b.stop()));
    b1.setExpose({ url: `${await startEchoAgent(cleanup, { streaming: false })}/a2a` });
    b2.setExpose({ url: `${await startEchoAgent(cleanup)}/a2a` });
    expect(await a2aSend(mine, "s1", { text: "polled" })).toMatchObject({ state: "completed", artifacts: ["reply: echo: polled"] });
    for (const who of ["s1", "s2"]) {
      const r = await a2aSend(mine, who, { text: "slow:1500 later", waitMs: 300 });
      expect(r.pending, who).toBe(true);
      await new Promise((res) => setTimeout(res, 1800));
      expect(await a2aTask(mine, who, r.taskId!)).toMatchObject({ state: "completed", artifacts: ["reply: echo: later"] });
    }
  });
});

