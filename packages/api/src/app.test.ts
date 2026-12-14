import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "@1claw/whisper-core";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { WhisperAgent } from "@1claw/whisper-sdk";
import { createApi } from "./app.js";

const TOKEN = "test-token-0123456789";
const agents: WhisperAgent[] = [];
afterEach(async () => Promise.all(agents.splice(0).map((a) => a.stop())));

async function setup() {
  const bus = new MemoryBus();
  const mk = async (name: string) => {
    const a = await WhisperAgent.start({ name, store: new MemoryStore(), transports: [new MemoryTransport(bus)] });
    agents.push(a);
    return a;
  };
  const [a, b] = [await mk("a"), await mk("b")];
  const api = createApi(a, { token: TOKEN });
  const call = (method: string, path: string, body?: unknown, token = TOKEN) =>
    api.request(path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { a, b, call };
}

describe("REST API", () => {
  it("requires the bearer token", async () => {
    const { call } = await setup();
    expect((await call("GET", "/v1/me", undefined, "wrong-token-xxxxxxxx")).status).toBe(401);
    expect((await call("GET", "/v1/health")).status).toBe(200);
  });

  it("adds contacts, sends DMs, reads replies with long-poll", async () => {
    const { a, b, call } = await setup();
    expect((await call("POST", "/v1/contacts", { card: b.cardString, alias: "bobby" })).status).toBe(201);
    await b.addContact(a.cardString);

    const sent = await call("POST", "/v1/messages", { to: "bobby", text: "hi", waitForAck: true, ackTimeoutMs: 2000 });
    expect(sent.status).toBe(201);
    expect((await sent.json()).acked).toBe(true);

    setTimeout(() => void b.sendText(a.id, "hi back"), 20);
    const res = await call("GET", "/v1/messages?wait=2000&markRead=true");
    const { messages } = await res.json();
    expect(messages).toHaveLength(1);
    expect(messages[0].body.text).toBe("hi back");
  });

  it("maps errors to status codes", async () => {
    const { call } = await setup();
    const r = await call("POST", "/v1/messages", { to: "nobody", text: "x" });
    expect(r.status).toBe(404);
    expect((await r.json()).error.code).toBe("UNKNOWN_CONTACT");
    expect((await call("POST", "/v1/contacts", { card: "garbage" })).status).toBe(400);
  });

  it("creates groups and posts to them", async () => {
    const { a, b, call } = await setup();
    await call("POST", "/v1/contacts", { card: b.cardString });
    const joined = new Promise((r) => b.once("group", r));
    const g = await (await call("POST", "/v1/groups", { name: "squad", members: [b.id] })).json();
    await joined;
    const got = new Promise<unknown>((r) => b.once("message", (m) => r(m.message.body)));
    expect((await call("POST", `/v1/groups/${g.id}/messages`, { type: "task.request", body: { taskId: "1", title: "fix ci" } })).status).toBe(201);
    expect(await got).toEqual({ taskId: "1", title: "fix ci" });
    expect(a.id).toBeTruthy();
  });
});
