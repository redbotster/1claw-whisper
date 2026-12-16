import { createHash, createPublicKey, verify } from "node:crypto";

/**
 * Proof that a person, not the software driving their session, took a human action (answered a
 * question, passed a PR's human stage, added a passkey). Whichever client asks for the action
 * (a TUI, Claude Code, another assistant, a script), the person confirms out of band:
 *
 * - passkey: a WebAuthn assertion (Touch ID, Windows Hello, a security key) over the exact action.
 *   Every machine on the team checks it against the operator's registered public key, so it holds
 *   even if the operator's machine or Whisper identity is compromised.
 * - 1claw: an approval decided in 1Claw (dashboard, mobile app with Face ID, SMS for low-risk tiers).
 *   The operator's machine checked it with 1Claw; other machines see the approval id but can't check
 *   it themselves, so it is as strong as the operator's machine.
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
    return { kind: "1claw", approvalId, decidedAt: s("decidedAt", 64), decidedBy: s("decidedBy", 200), riskTier: Number.isInteger(p.riskTier) ? (p.riskTier as number) : undefined };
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
}): { ok: true; via: ConfirmMethod } | { ok: false; reason: string } {
  const { proof } = o;
  if (!proof) return o.confirm.includes("tui") ? { ok: true, via: "tui" } : { ok: false, reason: `needs a person's confirmation (${o.confirm.join(" or ")})` };
  if (!o.confirm.includes(proof.kind)) return o.confirm.includes("tui") ? { ok: true, via: "tui" } : { ok: false, reason: `the team doesn't accept ${proof.kind} confirmations (policy.confirm: ${o.confirm.join(", ")})` };
  if (proof.kind === "1claw") return { ok: true, via: "1claw" };
  const key = o.keys.find((k) => k.credentialId === proof.credentialId);
  if (!key) return { ok: false, reason: "signed with a passkey this person hasn't registered" };
  const v = verifyPasskey(proof, key, o.action);
  return v.ok ? { ok: true, via: "passkey" } : v;
}
