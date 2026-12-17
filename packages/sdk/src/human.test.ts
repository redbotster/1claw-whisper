import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "@1claw/whisper-core";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { challengeOf, checkHumanProof, Coordinator, defaultPolicy, ONECLAW_RECEIPT_KEYS, oneClawActionOf, parsePolicy, prGates, receiptKeyId, verifyOneClawReceipt, verifyPasskey, WhisperAgent, type HumanAction, type OneClawReceipt, type OneClawTrust, type PasskeyKey, type PasskeyProof, type ReceiptKey, type TeamByName } from "./index.js";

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

/** A stand-in for 1Claw's receipt signer: real Ed25519 JWS receipts, in the documented shape. */
export function softOneClaw(o: { approver?: string; org?: string } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = (publicKey.export({ format: "jwk" }) as { x: string }).x;
  const key: ReceiptKey = { kid: receiptKeyId(x), x };
  const approver = o.approver ?? "8d1c3a52-6f0e-4b7a-9c1d-2e3f4a5b6c7d";
  const org = o.org ?? "org-1";
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const receipt = (action: HumanAction, approvalId: string, over: Partial<OneClawReceipt> & { typ?: string; kid?: string; alg?: string } = {}) => {
    const { typ, kid, alg, ...body } = over;
    const head = enc({ alg: alg ?? "EdDSA", kid: kid ?? key.kid, typ: typ ?? "1claw-approval-receipt+jwt" });
    const payload = enc({
      v: 1, approval_id: approvalId, org_id: org, agent_id: "agent-1", action: oneClawActionOf(action), target_type: "decision", target_id: "x",
      challenge: challengeOf(action), summary_sha256: "0".repeat(64), decision: "approved", decided_by: approver, decided_at: "2026-12-16T17:00:00Z",
      auth_method: "passkey", risk_tier: 2, iat: 1797440400, ...body,
    });
    return `${head}.${payload}.${sign(null, Buffer.from(`${head}.${payload}`), privateKey).toString("base64url")}`;
  };
  const trust: OneClawTrust = { approvers: [approver], org, keys: [key] };
  return { key, approver, trust, receipt, proof: (approvalId = "apr_1") => async (a: HumanAction) => ({ kind: "1claw" as const, approvalId, riskTier: 2, receipt: receipt(a, approvalId) }) };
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

async function setup(confirm: ("tui" | "passkey" | "1claw")[] | undefined, oneclaw?: OneClawTrust) {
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
  if (oneclaw) policy.oneclaw = oneclaw;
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
    const oc = softOneClaw();
    const { c, gid } = await setup(["passkey", "1claw"], oc.trust);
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
    // A 1Claw approval counts when its signed receipt checks out; without one, it doesn't (no tui in the policy).
    await c.lead!.prOpened(gid, { number: 8, title: "docs", reviewer: "dev" });
    await until(async () => (await c.op!.board(gid)).prs.length === 2);
    await c.op!.stageResult(gid, 8, "human", true, "", { proof: async () => ({ kind: "1claw", approvalId: "apr_0", riskTier: 2 }) });
    await settle(150);
    expect((await c.lead!.board(gid)).rejected.some((r) => /without a signed receipt/.test(r.reason))).toBe(true);
    await c.op!.stageResult(gid, 8, "human", true, "", { proof: oc.proof() });
    await until(async () => (await c.lead!.board(gid)).prs[1]!.stages.some((s) => s.via === "1claw"));
    expect((await c.lead!.board(gid)).prs[1]!.stages.find((s) => s.via === "1claw")!.confirmation).toEqual({ via: "1claw", approvalId: "apr_1", decidedBy: oc.approver, authMethod: "passkey" });
    expect((await c.lead!.board(gid)).prs[0]!.stages.at(-1)!.confirmation).toEqual({ via: "passkey", credentialId: pk.key.credentialId });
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

describe("1Claw approval receipts", () => {
  const action: HumanAction = { kind: "decide", group: "g1", decisionId: "D-1", answer: "b" };

  it("the pinned key's id is its thumbprint", () => {
    for (const k of ONECLAW_RECEIPT_KEYS) expect(receiptKeyId(k.x)).toBe(k.kid);
  });

  it("accepts a receipt for this approval and action, approved with a step-up by a listed approver", () => {
    const oc = softOneClaw();
    const v = verifyOneClawReceipt(oc.receipt(action, "apr_1"), { approvalId: "apr_1", action, trust: oc.trust });
    expect(v).toMatchObject({ ok: true, receipt: { decided_by: oc.approver, auth_method: "passkey" } });
  });

  it("refuses anything else", () => {
    const oc = softOneClaw();
    const other = softOneClaw();
    const check = (jws: string, o: { approvalId?: string; act?: HumanAction; trust?: OneClawTrust } = {}) => {
      const v = verifyOneClawReceipt(jws, { approvalId: o.approvalId ?? "apr_1", action: o.act ?? action, trust: o.trust ?? oc.trust });
      return v.ok ? "ok" : v.reason;
    };
    const r = (over: Parameters<typeof oc.receipt>[2] = {}) => oc.receipt(action, "apr_1", over);
    expect(check(r())).toBe("ok");
    expect(check(r(), { act: { ...action, answer: "a" } })).toMatch(/challenge doesn't match/);
    expect(check(r(), { approvalId: "apr_2" })).toMatch(/different approval/);
    expect(check(r({ action: "whisper.approve" }))).toMatch(/for action whisper.approve/);
    expect(check(r({ decision: "rejected" }))).toMatch(/rejected it/);
    expect(check(r({ auth_method: "session" }))).toMatch(/not a step-up/);
    expect(check(r({ auth_method: "sms_reply" }))).toMatch(/not a step-up/);
    expect(check(r({ risk_tier: 1 }))).toMatch(/below 2/);
    expect(check(r({ decided_by: "someone-else" }))).toMatch(/isn't in policy.oneclaw.approvers/);
    expect(check(r({ org_id: "org-2" }))).toMatch(/org org-2/);
    expect(check(r(), { trust: { keys: oc.trust.keys } })).toMatch(/lists no 1Claw approvers/);
    expect(check(r({ v: 2 }))).toMatch(/unknown version/);
    expect(check(r({ typ: "JWT" }))).toMatch(/not an approval receipt/);
    expect(check(r({ alg: "none" }))).toMatch(/unexpected algorithm/);
    // Signed by a key the team doesn't know, or by a known kid with another key's signature.
    expect(check(other.receipt(action, "apr_1", { decided_by: oc.approver, org_id: "org-1" }))).toMatch(/unknown key/);
    expect(check(other.receipt(action, "apr_1", { kid: oc.key.kid, decided_by: oc.approver, org_id: "org-1" }))).toMatch(/bad signature/);
    // Tampered payload.
    const [h, , sig] = r().split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(r().split(".")[1]!, "base64url").toString()), challenge: challengeOf({ ...action, answer: "a" }) })).toString("base64url");
    expect(check(`${h}.${forged}.${sig}`, { act: { ...action, answer: "a" } })).toMatch(/bad signature/);
    // A key listed under someone else's kid, and a retired key used after retirement.
    expect(check(r(), { trust: { ...oc.trust, keys: [{ kid: oc.key.kid, x: other.key.x }] } })).toMatch(/doesn't match its id/);
    expect(check(r({ iat: 1797440400 }), { trust: { ...oc.trust, keys: [{ ...oc.key, retiredAt: "2026-01-01T00:00:00Z" }] } })).toMatch(/after it was retired/);
    expect(check(r({ iat: 1700000000 }), { trust: { ...oc.trust, keys: [{ ...oc.key, retiredAt: "2026-01-01T00:00:00Z" }] } })).toBe("ok");
    // Junk from a board policy (not lists) doesn't widen anything: a string isn't a list of approvers.
    expect(check(r(), { trust: { ...oc.trust, approvers: oc.approver as unknown as string[] } })).toMatch(/lists no 1Claw approvers/);
    expect(check("a.b")).toMatch(/malformed/);
  });

  it("without tui, a 1Claw proof needs a good receipt; with tui, a missing one counts as the TUI", () => {
    const oc = softOneClaw();
    const bare = { kind: "1claw" as const, approvalId: "apr_1" };
    expect(checkHumanProof({ confirm: ["1claw"], keys: [], action, proof: bare, oneclaw: oc.trust })).toMatchObject({ ok: false, reason: /without a signed receipt/ });
    expect(checkHumanProof({ confirm: ["1claw"], keys: [], action, proof: { ...bare, receipt: oc.receipt(action, "apr_1") }, oneclaw: oc.trust })).toMatchObject({ ok: true, via: "1claw", confirmation: { via: "1claw", approvalId: "apr_1", decidedBy: oc.approver } });
    expect(checkHumanProof({ confirm: ["tui", "1claw"], keys: [], action, proof: bare, oneclaw: oc.trust })).toEqual({ ok: true, via: "tui", confirmation: { via: "tui" } });
  });

  it("policy.oneclaw is parsed and checked", () => {
    const oc = softOneClaw();
    const parse = (oneclaw: unknown) => parsePolicy({ confirm: ["1claw"], oneclaw }, { agents: [], machines: [] });
    expect(parse({ approvers: [oc.approver.toUpperCase()], org: "org-1", keys: [oc.key] }).oneclaw).toEqual({ approvers: [oc.approver], org: "org-1", keys: [oc.key] });
    expect(() => parse({ approver: ["x"] })).toThrow(/oneclaw.approver is not a setting/);
    expect(() => parse({ keys: [{ kid: "nope", x: oc.key.x }] })).toThrow(/thumbprint/);
    expect(() => parse("x")).toThrow(/oneclaw must be a map/);
  });
});
