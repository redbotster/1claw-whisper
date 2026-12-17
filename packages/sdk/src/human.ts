import { createHash, createPublicKey, verify } from "node:crypto";

/**
 * Proof that a person, not the software driving their session, took a human action (answered a
 * question, passed a PR's human stage, added a passkey). Whichever client asks for the action
 * (a TUI, Claude Code, another assistant, a script), the person confirms out of band:
 *
 * - passkey: a WebAuthn assertion (Touch ID, Windows Hello, a security key) over the exact action.
 *   Every machine on the team checks it against the operator's registered public key, so it holds
 *   even if the operator's machine or Whisper identity is compromised.
 * - 1claw: an approval decided in 1Claw (dashboard or mobile app, stepped up with a passkey, TOTP or
 *   password). 1Claw signs a receipt (Ed25519 JWS) over the action's challenge, the decision and who
 *   decided; every machine checks it against 1Claw's pinned keys and the team's listed approvers.
 *   Without a receipt (older 1Claw), a 1Claw approval counts no more than typing in the TUI.
 */
export type HumanProof = PasskeyProof | OneClawProof;

export interface PasskeyProof {
  kind: "passkey";
  /** base64url credential id. */
  credentialId: string;
  /** base64url WebAuthn authenticatorData, clientDataJSON and signature. */
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

export interface OneClawProof {
  kind: "1claw";
  approvalId: string;
  decidedAt?: string;
  /** Who decided, as 1Claw reported it. */
  decidedBy?: string;
  riskTier?: number;
  /** 1Claw's signed approval receipt (compact JWS). What makes the approval checkable on every machine. */
  receipt?: string;
}

/** What a board keeps about a checked confirmation, to show how a person confirmed. */
export interface Confirmation {
  via: ConfirmMethod;
  /** 1Claw: the approval, who decided (1Claw user id) and the step-up, from the checked receipt. */
  approvalId?: string;
  decidedBy?: string;
  authMethod?: string;
  /** Passkey: which one signed. */
  credentialId?: string;
}

/** How a person may confirm. tui: typing in the TUI is enough (no proof). */
export type ConfirmMethod = "tui" | "passkey" | "1claw";
export const CONFIRM_METHODS: readonly ConfirmMethod[] = ["tui", "passkey", "1claw"];

/** An operator's passkey: published on the board, checked by every machine. */
export interface PasskeyKey {
  credentialId: string;
  /** base64url SubjectPublicKeyInfo (DER), from PublicKeyCredential.response.getPublicKey(). */
  publicKey: string;
  /** COSE algorithm: -7 ES256, -8 EdDSA, -257 RS256. */
  alg: number;
  label?: string;
}

/** The exact thing a person confirms. The passkey signs a hash of its statement. */
export type HumanAction =
  | { kind: "decide"; group: string; decisionId: string; answer: string }
  | { kind: "stage"; group: string; number: number; ok: boolean; head?: string }
  | { kind: "addkey"; group: string; credentialId: string; publicKey: string };

/** One line per field, so no two actions share a statement. */
export function statementOf(a: HumanAction): string {
  switch (a.kind) {
    case "decide":
      return ["whisper/human/v1", "decide", a.group, a.decisionId, a.answer].join("\n");
    case "stage":
      return ["whisper/human/v1", "stage", a.group, String(a.number), a.ok ? "approve" : "reject", a.head ?? ""].join("\n");
    case "addkey":
      return ["whisper/human/v1", "addkey", a.group, a.credentialId, a.publicKey].join("\n");
  }
}

const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const unb64u = (s: string) => Buffer.from(s, "base64url");

/** The WebAuthn challenge for an action: sha256 of its statement, base64url. */
export function challengeOf(a: HumanAction): string {
  return b64u(createHash("sha256").update(statementOf(a)).digest());
}

/** The relying party is the machine itself: confirmation pages are served on http://localhost. */
export const PASSKEY_RP_ID = "localhost";

/**
 * Checks a WebAuthn assertion: signed by `key`, over `challengeOf(action)`, from a page on
 * http://localhost, with the person present and verified (UV: biometrics or PIN).
 */
export function verifyPasskey(p: PasskeyProof, key: PasskeyKey, action: HumanAction): { ok: true } | { ok: false; reason: string } {
  try {
    if (p.credentialId !== key.credentialId) return { ok: false, reason: "signed with a different passkey" };
    const clientData = unb64u(p.clientDataJSON);
    const cd = JSON.parse(clientData.toString("utf8")) as { type?: string; challenge?: string; origin?: string };
    if (cd.type !== "webauthn.get") return { ok: false, reason: "not a passkey assertion" };
    if (cd.challenge !== challengeOf(action)) return { ok: false, reason: "the passkey signed something else" };
    if (!/^http:\/\/localhost(:\d+)?$/.test(cd.origin ?? "")) return { ok: false, reason: `signed on ${cd.origin}, not on this machine's confirmation page` };
    const auth = unb64u(p.authenticatorData);
    if (auth.length < 37) return { ok: false, reason: "malformed authenticator data" };
    if (!auth.subarray(0, 32).equals(createHash("sha256").update(PASSKEY_RP_ID).digest())) return { ok: false, reason: "passkey for another site" };
    const flags = auth[32]!;
    if (!(flags & 0x01)) return { ok: false, reason: "no one was present (UP flag)" };
    if (!(flags & 0x04)) return { ok: false, reason: "the person wasn't verified (no biometrics or PIN)" };
    const data = Buffer.concat([auth, createHash("sha256").update(clientData).digest()]);
    const pub = createPublicKey({ key: unb64u(key.publicKey), format: "der", type: "spki" });
    const sig = unb64u(p.signature);
    const good =
      key.alg === -7 ? verify("sha256", data, { key: pub, dsaEncoding: "der" }, sig)
      : key.alg === -257 ? verify("sha256", data, pub, sig)
      : key.alg === -8 ? verify(null, data, pub, sig)
      : false;
    return good ? { ok: true } : { ok: false, reason: key.alg === -7 || key.alg === -8 || key.alg === -257 ? "bad passkey signature" : `unsupported passkey algorithm ${key.alg}` };
  } catch (e) {
    return { ok: false, reason: `malformed passkey proof (${(e as Error).message})` };
  }
}

/** Sanitizes a proof from a message body (anything else is dropped). */
export function readProof(v: unknown): HumanProof | undefined {
  if (!v || typeof v !== "object") return undefined;
  const p = v as Record<string, unknown>;
  const s = (k: string, max = 4096) => (typeof p[k] === "string" && (p[k] as string).length <= max ? (p[k] as string) : undefined);
  if (p.kind === "passkey") {
    const [credentialId, authenticatorData, clientDataJSON, signature] = [s("credentialId", 1024), s("authenticatorData"), s("clientDataJSON"), s("signature", 2048)];
    if (!credentialId || !authenticatorData || !clientDataJSON || !signature) return undefined;
    return { kind: "passkey", credentialId, authenticatorData, clientDataJSON, signature };
  }
  if (p.kind === "1claw") {
    const approvalId = s("approvalId", 200);
    if (!approvalId) return undefined;
    const receipt = s("receipt", 8192);
    return { kind: "1claw", approvalId, decidedAt: s("decidedAt", 64), decidedBy: s("decidedBy", 200), riskTier: Number.isInteger(p.riskTier) ? (p.riskTier as number) : undefined, ...(receipt ? { receipt } : {}) };
  }
  return undefined;
}

export function readPasskeyKey(v: unknown): PasskeyKey | undefined {
  if (!v || typeof v !== "object") return undefined;
  const k = v as Record<string, unknown>;
  if (typeof k.credentialId !== "string" || k.credentialId.length > 1024 || typeof k.publicKey !== "string" || k.publicKey.length > 2048 || !Number.isInteger(k.alg)) return undefined;
  try {
    createPublicKey({ key: unb64u(k.publicKey), format: "der", type: "spki" });
  } catch {
    return undefined;
  }
  return { credentialId: k.credentialId, publicKey: k.publicKey, alg: k.alg as number, ...(typeof k.label === "string" ? { label: k.label.slice(0, 100) } : {}) };
}

/**
 * Whether a human action from `from` is confirmed well enough for the team's policy.
 * `confirm` is the policy's list; without "tui" in it, a proof of an allowed kind is required.
 */
export function checkHumanProof(o: {
  confirm: readonly ConfirmMethod[];
  keys: readonly PasskeyKey[];
  action: HumanAction;
  proof: HumanProof | undefined;
  oneclaw?: OneClawTrust;
}): { ok: true; via: ConfirmMethod; confirmation: Confirmation } | { ok: false; reason: string } {
  const { proof } = o;
  const tui = { ok: true as const, via: "tui" as const, confirmation: { via: "tui" as const } };
  if (!proof) return o.confirm.includes("tui") ? tui : { ok: false, reason: `needs a person's confirmation (${o.confirm.join(" or ")})` };
  if (!o.confirm.includes(proof.kind)) return o.confirm.includes("tui") ? tui : { ok: false, reason: `the team doesn't accept ${proof.kind} confirmations (policy.confirm: ${o.confirm.join(", ")})` };
  if (proof.kind === "1claw") {
    // Only a receipt is checkable here. Without one (or with a bad one) it is the operator's word, like the TUI.
    const v = proof.receipt ? verifyOneClawReceipt(proof.receipt, { approvalId: proof.approvalId, action: o.action, trust: o.oneclaw }) : { ok: false as const, reason: "1Claw approval without a signed receipt" };
    if (v.ok) return { ok: true, via: "1claw", confirmation: { via: "1claw", approvalId: proof.approvalId, decidedBy: v.receipt.decided_by, authMethod: v.receipt.auth_method } };
    return o.confirm.includes("tui") ? tui : v;
  }
  const key = o.keys.find((k) => k.credentialId === proof.credentialId);
  if (!key) return { ok: false, reason: "signed with a passkey this person hasn't registered" };
  const v = verifyPasskey(proof, key, o.action);
  return v.ok ? { ok: true, via: "passkey", confirmation: { via: "passkey", credentialId: key.credentialId } } : v;
}

// ---- 1Claw approval receipts (https://1claw.co/docs/treasury/approval-receipts) ----

/** A 1Claw receipt-signing key (Ed25519). kid is its RFC 7638 thumbprint. */
export interface ReceiptKey {
  kid: string;
  /** base64url Ed25519 public key (the JWK's x). */
  x: string;
  /** A retired key still checks receipts issued before this time. */
  retiredAt?: string;
}

/** 1Claw's receipt keys, pinned (also listed at https://api.1claw.co/.well-known/approval-receipt-keys.json). */
export const ONECLAW_RECEIPT_KEYS: readonly ReceiptKey[] = [
  { kid: "iKmk-RvdPi6yLY43tgVPPCWVJmENctolui2Ui8UUe5o", x: "By_sWO6SXGY8ZFAK3gEjzsR3tABJC9xQtdoJa5ozPLg" },
];
export const ONECLAW_RECEIPT_TYP = "1claw-approval-receipt+jwt";
/** Step-ups that count as a person approving (session alone, email links and SMS replies don't). */
export const ONECLAW_STEP_UPS: readonly string[] = ["passkey", "totp", "password"];

/** Which 1Claw approvals a team trusts. approvers is required: without it any 1Claw user could approve. */
export interface OneClawTrust {
  /** 1Claw user ids (UUIDs) whose approvals count. */
  approvers?: readonly string[];
  /** 1Claw organization id the approval must come from. */
  org?: string;
  /** Receipt keys in addition to the pinned ones (for a key 1Claw added after this release). */
  keys?: readonly ReceiptKey[];
  /** Accepted auth_method values. Default ONECLAW_STEP_UPS. */
  auth?: readonly string[];
}

export interface OneClawReceipt {
  v: number;
  approval_id: string;
  org_id: string;
  agent_id: string;
  action: string;
  target_type: string;
  target_id: string;
  challenge: string;
  summary_sha256: string;
  decision: string;
  decided_by: string;
  decided_at: string;
  auth_method: string;
  risk_tier: number;
  iat: number;
}

/** The 1Claw action name for a human action. */
export function oneClawActionOf(a: HumanAction): string {
  return a.kind === "decide" ? "whisper.decide" : a.kind === "stage" ? "whisper.approve" : "whisper.passkey_add";
}

/** RFC 7638 thumbprint of an Ed25519 public key. */
export function receiptKeyId(x: string): string {
  return b64u(createHash("sha256").update(JSON.stringify({ crv: "Ed25519", kty: "OKP", x })).digest());
}

/** Reads a receipt's payload without checking it (to show who decided). */
export function readReceipt(jws: string): OneClawReceipt | undefined {
  try {
    return JSON.parse(unb64u(jws.split(".")[1] ?? "").toString("utf8")) as OneClawReceipt;
  } catch {
    return undefined;
  }
}

/**
 * Checks a 1Claw approval receipt offline: signed by a known 1Claw key whose kid is its thumbprint,
 * for this approval, over `challengeOf(action)`, approved with a step-up by a listed approver.
 */
export function verifyOneClawReceipt(jws: string, o: { approvalId: string; action: HumanAction; trust?: OneClawTrust }): { ok: true; receipt: OneClawReceipt } | { ok: false; reason: string } {
  const bad = (reason: string) => ({ ok: false as const, reason: `1Claw receipt: ${reason}` });
  // Trust comes from the board's policy, which arrives in a message: take only well-formed lists.
  const list = <T>(v: unknown, ok: (x: unknown) => boolean): T[] | undefined => (Array.isArray(v) ? (v.filter(ok) as T[]) : undefined);
  const isStr = (x: unknown) => typeof x === "string";
  const approvers = (list<string>(o.trust?.approvers, isStr) ?? []).map((x) => x.toLowerCase());
  const extraKeys = list<ReceiptKey>(o.trust?.keys, (k) => !!k && typeof k === "object" && isStr((k as ReceiptKey).kid) && isStr((k as ReceiptKey).x)) ?? [];
  const auth = list<string>(o.trust?.auth, isStr) ?? ONECLAW_STEP_UPS;
  const org = typeof o.trust?.org === "string" ? o.trust.org : undefined;
  try {
    const parts = jws.split(".");
    if (parts.length !== 3 || parts.some((x) => !/^[A-Za-z0-9_-]+$/.test(x))) return bad("malformed");
    const header = JSON.parse(unb64u(parts[0]!).toString("utf8")) as { alg?: string; kid?: string; typ?: string };
    if (header.alg !== "EdDSA") return bad(`unexpected algorithm ${header.alg}`);
    if (header.typ !== ONECLAW_RECEIPT_TYP) return bad(`not an approval receipt (typ ${header.typ})`);
    const key = [...ONECLAW_RECEIPT_KEYS, ...extraKeys].find((k) => k.kid === header.kid);
    if (!key) return bad(`signed with an unknown key ${header.kid}`);
    if (key.retiredAt !== undefined && typeof key.retiredAt !== "string") return bad("malformed key");
    if (receiptKeyId(key.x) !== key.kid) return bad(`key ${key.kid} doesn't match its id`);
    const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.x }, format: "jwk" });
    if (!verify(null, Buffer.from(`${parts[0]}.${parts[1]}`, "ascii"), pub, unb64u(parts[2]!))) return bad("bad signature");
    const r = JSON.parse(unb64u(parts[1]!).toString("utf8")) as OneClawReceipt;
    if (r.v !== 1) return bad(`unknown version ${r.v}`);
    if (key.retiredAt && !(Number.isFinite(r.iat) && r.iat * 1000 <= Date.parse(key.retiredAt))) return bad(`signed with key ${key.kid} after it was retired`);
    if (r.approval_id !== o.approvalId) return bad("for a different approval");
    if (r.challenge !== challengeOf(o.action)) return bad("approves something else (challenge doesn't match)");
    if (r.action !== oneClawActionOf(o.action)) return bad(`for action ${r.action}, not ${oneClawActionOf(o.action)}`);
    if (r.decision !== "approved") return bad(`the person ${r.decision === "rejected" ? "rejected it" : `decided ${r.decision}`}`);
    if (!auth.includes(r.auth_method)) return bad(`approved with ${r.auth_method}, not a step-up (${auth.join(", ")})`);
    if (!Number.isInteger(r.risk_tier) || r.risk_tier < 2) return bad(`approved at risk tier ${r.risk_tier}, below 2`);
    if (org && r.org_id !== org) return bad(`from 1Claw org ${r.org_id}, not the team's`);
    if (!approvers.length) return bad(`the team lists no 1Claw approvers (add policy.oneclaw.approvers: [${r.decided_by}])`);
    if (typeof r.decided_by !== "string" || !approvers.includes(r.decided_by.toLowerCase())) return bad(`decided by ${r.decided_by}, who isn't in policy.oneclaw.approvers`);
    return { ok: true, receipt: r };
  } catch (e) {
    return bad(`malformed (${(e as Error).message})`);
  }
}
