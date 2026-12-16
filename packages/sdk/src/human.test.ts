import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "@1claw/whisper-core";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { challengeOf, Coordinator, defaultPolicy, prGates, verifyPasskey, WhisperAgent, type HumanAction, type PasskeyKey, type PasskeyProof, type TeamByName } from "./index.js";

/** A software stand-in for Touch ID: real P-256 WebAuthn assertions, so the checks run for real. */
export function softPasskey(o: { origin?: string; rpId?: string; uv?: boolean } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const credentialId = randomBytes(16).toString("base64url");
  const key: PasskeyKey = { credentialId, publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"), alg: -7, label: "test key" };
  const assert = (action: HumanAction, over: { challenge?: string } = {}): PasskeyProof => {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: over.challenge ?? challengeOf(action), origin: o.origin ?? "http://localhost:49152" }));
    const authenticatorData = Buffer.concat([createHash("sha256").update(o.rpId ?? "localhost").digest(), Buffer.from([o.uv === false ? 0x01 : 0x05]), Buffer.from([0, 0, 0, 1])]);
    const signature = sign("sha256", Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]), { key: privateKey, dsaEncoding: "der" });
    return { kind: "passkey", credentialId, authenticatorData: authenticatorData.toString("base64url"), clientDataJSON: clientDataJSON.toString("base64url"), signature: signature.toString("base64url") };
  };
  return { key, assert, proof: () => async (a: HumanAction) => assert(a) };
}

const running: WhisperAgent[] = [];
afterEach(async () => Promise.all(running.splice(0).map((a) => a.stop())));
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => Promise<boolean> | boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await settle(20);
  }
  throw new Error("timed out");
};

async function setup(confirm: ("tui" | "passkey" | "1claw")[] | undefined) {
  const bus = new MemoryBus();
  const names = ["lead", "dev", "op"];
  const agents: Record<string, WhisperAgent> = {};
  for (const n of names) {
    agents[n] = await WhisperAgent.start({ name: n, store: new MemoryStore(), transports: [new MemoryTransport(bus)], presenceIntervalMs: 0 });
    running.push(agents[n]!);
  }
  for (const a of names) for (const b of names) if (a !== b) await agents[a]!.addContact(agents[b]!.cardString, { alias: b, trust: "verified" });
  const team: TeamByName = { lead: "lead", members: { lead: { github: "alice", can: ["merge", "create-task", "review"] }, dev: { github: "bob", can: ["review"] }, op: { operator: true, machine: "laptop" } } };
  const policy = defaultPolicy();
  policy.stages = [{ kind: "review", approvals: 1, from: "any" }, { kind: "human" }];
  if (confirm) policy.confirm = confirm;
  const c = Object.fromEntries(names.map((n) => [n, new Coordinator(agents[n]!)])) as Record<string, Coordinator>;
  const b = await c.lead!.openProject({ repo: "acme/x", members: ["dev", "op"], team, policy });
  await until(async () => (await Promise.all(names.map(async (n) => (await agents[n]!.groups()).length))).every((x) => x === 1));
  await settle();
  return { agents, c, gid: b.groupId };
}

describe("passkey proofs", () => {
  const action: HumanAction = { kind: "decide", group: "G", decisionId: "D-1", answer: "drop it" };
  it("accepts a real assertion and refuses one for another action, origin, site or without user verification", () => {
    const pk = softPasskey();
    expect(verifyPasskey(pk.assert(action), pk.key, action)).toEqual({ ok: true });
    expect(verifyPasskey(pk.assert(action), pk.key, { ...action, answer: "keep it" })).toMatchObject({ ok: false, reason: /something else/ });
    expect(verifyPasskey(softPasskey({ origin: "https://evil.example" }).assert(action), { ...pk.key }, action).ok).toBe(false);
    const other = softPasskey({ origin: "https://evil.example" });
    expect(verifyPasskey(other.assert(action), other.key, action)).toMatchObject({ ok: false, reason: /not on this machine/ });
    const site = softPasskey({ rpId: "evil.example" });
    expect(verifyPasskey(site.assert(action), site.key, action)).toMatchObject({ ok: false, reason: /another site/ });
    const nouv = softPasskey({ uv: false });
    expect(verifyPasskey(nouv.assert(action), nouv.key, action)).toMatchObject({ ok: false, reason: /verified/ });
    // Someone else's key, claiming this credential id.
    const forger = softPasskey();
    expect(verifyPasskey({ ...forger.assert(action), credentialId: pk.key.credentialId }, pk.key, action)).toMatchObject({ ok: false, reason: /bad passkey signature/ });
  });
});

describe("policy.confirm on the board", () => {
  it("without tui, an answer needs the person's passkey over exactly that answer", async () => {
    const { c, gid } = await setup(["passkey"]);
    const pk = softPasskey();
    await c.op!.addPasskey(gid, pk.key);
    await until(async () => ((await c.lead!.board(gid)).operatorKeys[(await c.op!.resolve("me"))] ?? []).length === 1);
    await c.dev!.ask(gid, { question: "Is a lone U+FE0F a word?", options: ["yes", "no"] });
    await until(async () => (await c.op!.board(gid)).decisions.length === 1);
    // No proof (what a model driving the operator's session could send): ignored by every board.
    await c.op!.decide(gid, "1", "a");
    await settle(150);
    expect((await c.lead!.board(gid)).decisions[0]!.answer).toBeUndefined();
    expect((await c.lead!.board(gid)).rejected.at(-1)!.reason).toMatch(/needs a person's confirmation \(passkey\)/);
    // A passkey proof for a different answer: ignored.
    await c.op!.decide(gid, "1", "a", { proof: async (a) => pk.assert({ ...a, answer: "no" } as HumanAction) });
    await settle(150);
    expect((await c.lead!.board(gid)).decisions[0]!.answer).toBeUndefined();
    // The real thing.
    await c.op!.decide(gid, "1", "b", { proof: pk.proof() });
    await until(async () => (await c.lead!.board(gid)).decisions[0]!.answer === "no");
    expect((await c.dev!.board(gid)).decisions[0]).toMatchObject({ answer: "no", answeredVia: "passkey" });
  });

  it("a human stage approval is bound to the PR and head commit the person saw", async () => {
    const { c, gid } = await setup(["passkey", "1claw"]);
    const pk = softPasskey();
    await c.op!.addPasskey(gid, pk.key);
    await c.lead!.prOpened(gid, { number: 7, title: "lib", reviewer: "dev" });
    await until(async () => (await c.dev!.board(gid)).prs.length === 1);
    await c.dev!.review(gid, 7, "approved", "ok");
    await until(async () => (await c.op!.board(gid)).prs[0]!.reviews.length === 1);
    // Signed for another head: ignored.
    await c.op!.stageResult(gid, 7, "human", true, "", { head: "abc123", proof: async (a) => pk.assert({ ...a, head: "fff" } as HumanAction) });
    await settle(150);
    expect(prGates(await c.lead!.board(gid), (await c.lead!.board(gid)).prs[0]!).find((g) => g.gate === "human")!.ok).toBe(false);
    await c.op!.stageResult(gid, 7, "human", true, "", { head: "abc123", proof: pk.proof() });
    await until(async () => prGates(await c.lead!.board(gid), (await c.lead!.board(gid)).prs[0]!).every((g) => g.ok));
    expect((await c.lead!.board(gid)).prs[0]!.stages.at(-1)).toMatchObject({ stage: "human", ok: true, head: "abc123", via: "passkey" });
    // A 1Claw approval is accepted too when the policy lists it (checked by the operator's machine).
    await c.lead!.prOpened(gid, { number: 8, title: "docs", reviewer: "dev" });
    await until(async () => (await c.op!.board(gid)).prs.length === 2);
    await c.op!.stageResult(gid, 8, "human", true, "", { proof: async () => ({ kind: "1claw", approvalId: "apr_1", riskTier: 2 }) });
    await until(async () => (await c.lead!.board(gid)).prs[1]!.stages.some((s) => s.via === "1claw"));
  });

  it("with tui allowed (the default), the TUI still works without a proof", async () => {
    const { c, gid } = await setup(undefined);
    await c.dev!.ask(gid, { question: "q?" });
    await until(async () => (await c.op!.board(gid)).decisions.length === 1);
    await c.op!.decide(gid, "1", "yes");
    await until(async () => (await c.lead!.board(gid)).decisions[0]!.answer === "yes");
    expect((await c.lead!.board(gid)).decisions[0]!.answeredVia).toBe("tui");
  });

  it("the first passkey is taken on trust; later ones must be signed with an earlier one", async () => {
    const { c, gid, agents } = await setup(["passkey"]);
    const first = softPasskey();
    const second = softPasskey();
    const intruder = softPasskey();
    await c.op!.addPasskey(gid, first.key);
    await until(async () => ((await c.lead!.board(gid)).operatorKeys[agents.op!.id] ?? []).length === 1);
    // Unsigned, or signed by the new key itself: refused.
    await c.op!.addPasskey(gid, intruder.key, { proof: intruder.proof() });
    await settle(150);
    expect((await c.lead!.board(gid)).operatorKeys[agents.op!.id]).toHaveLength(1);
    await c.op!.addPasskey(gid, second.key, { proof: first.proof() });
    await until(async () => ((await c.lead!.board(gid)).operatorKeys[agents.op!.id] ?? []).length === 2);
    // Agents can't register keys for anyone.
    await expect(c.dev!.addPasskey(gid, intruder.key)).rejects.toThrow(/operator/);
  });
});
