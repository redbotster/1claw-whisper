import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalJson, concat, equalBytes, fromB64u, toB64u, toHex, utf8 } from "./bytes.js";
import { WhisperError } from "./errors.js";

/** Prefix of every agent id. The rest is the base64url Ed25519 public key, so ids are self-certifying. */
export const AGENT_ID_PREFIX = "agt_";
export const CARD_PREFIX = "whisper:card:";

export interface KeyPair {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

/** Long-term identity of an agent. Keep secret: this is the agent's root of trust. */
export interface Identity {
  id: string;
  name: string;
  /** Ed25519: signs messages and the agent's contact card. */
  signing: KeyPair;
  /** X25519: receives encrypted direct messages. */
  agreement: KeyPair;
  createdAt: number;
}

export interface CardMeta {
  /** Agent framework, e.g. "grok", "dots", "muse", "claude-code". */
  framework?: string;
  /** The human or org operating the agent. */
  owner?: string;
  /** Free-form capability tags, e.g. ["code.review", "typescript"]. */
  capabilities?: string[];
  [key: string]: unknown;
}

/**
 * A self-signed, shareable description of an agent. Share it out of band
 * (paste it, QR code, a registry); it contains public keys only.
 */
export interface ContactCard {
  v: 1;
  id: string;
  name: string;
  signPub: string;
  dhPub: string;
  /** Content-topic suffix where this agent receives direct messages. */
  inbox: string;
  meta?: CardMeta;
  issuedAt: number;
  sig: string;
}

export function agentIdFromSigningKey(publicKey: Uint8Array): string {
  return AGENT_ID_PREFIX + toB64u(publicKey);
}

export function signingKeyFromAgentId(id: string): Uint8Array {
  if (!id.startsWith(AGENT_ID_PREFIX)) throw new WhisperError("MALFORMED", `not an agent id: ${id}`);
  const key = fromB64u(id.slice(AGENT_ID_PREFIX.length));
  if (key.length !== 32) throw new WhisperError("MALFORMED", `bad agent id length: ${id}`);
  return key;
}

export function generateIdentity(name: string): Identity {
  const signSk = ed25519.utils.randomSecretKey();
  const dhSk = x25519.utils.randomSecretKey();
  const signPk = ed25519.getPublicKey(signSk);
  return {
    id: agentIdFromSigningKey(signPk),
    name,
    signing: { secretKey: signSk, publicKey: signPk },
    agreement: { secretKey: dhSk, publicKey: x25519.getPublicKey(dhSk) },
    createdAt: Date.now(),
  };
}

/**
 * Inbox topics are bucketed: many agents share one bucket, so a network
 * observer learns only "someone in bucket N got a message", and recipients
 * find their own messages by trial decryption. More bits means less
 * anonymity but less wasted decryption work.
 */
export function inboxTopicFor(dhPub: Uint8Array, bucketBits = 8): string {
  if (bucketBits < 0 || bucketBits > 64) throw new RangeError("bucketBits must be 0..64");
  const h = sha256(concat(utf8("whisper/inbox/v1"), dhPub));
  let bucket = 0n;
  for (let i = 0; i < 8; i++) bucket = (bucket << 8n) | BigInt(h[i]!);
  bucket >>= BigInt(64 - bucketBits);
  return `inbox-${bucketBits}-${bucket.toString(16)}`;
}

const cardSigningBytes = (card: Omit<ContactCard, "sig">) =>
  concat(utf8("whisper/card/v1\n"), utf8(canonicalJson(card)));

export function createCard(identity: Identity, opts: { meta?: CardMeta; inboxBucketBits?: number } = {}): ContactCard {
  const unsigned: Omit<ContactCard, "sig"> = {
    v: 1,
    id: identity.id,
    name: identity.name,
    signPub: toB64u(identity.signing.publicKey),
    dhPub: toB64u(identity.agreement.publicKey),
    inbox: inboxTopicFor(identity.agreement.publicKey, opts.inboxBucketBits),
    meta: opts.meta,
    issuedAt: Date.now(),
  };
  const sig = ed25519.sign(cardSigningBytes(unsigned), identity.signing.secretKey);
  return { ...unsigned, sig: toB64u(sig) };
}

/** Throws unless the card is well formed, its id matches its key, and its signature verifies. */
export function verifyCard(card: unknown): ContactCard {
  const c = card as ContactCard;
  if (
    !c ||
    typeof c !== "object" ||
    c.v !== 1 ||
    typeof c.id !== "string" ||
    typeof c.name !== "string" ||
    typeof c.signPub !== "string" ||
    typeof c.dhPub !== "string" ||
    typeof c.inbox !== "string" ||
    typeof c.sig !== "string" ||
    typeof c.issuedAt !== "number"
  ) {
    throw new WhisperError("BAD_CARD", "malformed contact card");
  }
  if (!/^inbox-\d{1,2}-[0-9a-f]{1,16}$/.test(c.inbox)) throw new WhisperError("BAD_CARD", "bad inbox topic");
  const signPub = fromB64u(c.signPub);
  if (signPub.length !== 32 || fromB64u(c.dhPub).length !== 32) throw new WhisperError("BAD_CARD", "bad key length");
  if (!equalBytes(signingKeyFromAgentId(c.id), signPub)) throw new WhisperError("BAD_CARD", "id does not match signing key");
  const { sig, ...unsigned } = c;
  let ok = false;
  try {
    ok = ed25519.verify(fromB64u(sig), cardSigningBytes(unsigned), signPub);
  } catch {
    ok = false;
  }
  if (!ok) throw new WhisperError("BAD_CARD", "card signature invalid");
  return c;
}

export function encodeCard(card: ContactCard): string {
  return CARD_PREFIX + toB64u(utf8(JSON.stringify(card)));
}

export function decodeCard(input: string | ContactCard): ContactCard {
  if (typeof input !== "string") return verifyCard(input);
  const s = input.trim();
  let parsed: unknown;
  try {
    parsed = s.startsWith("{")
      ? JSON.parse(s)
      : JSON.parse(new TextDecoder().decode(fromB64u(s.startsWith(CARD_PREFIX) ? s.slice(CARD_PREFIX.length) : s)));
  } catch {
    throw new WhisperError("BAD_CARD", "could not parse contact card");
  }
  return verifyCard(parsed);
}

/** Short human-comparable fingerprint for out-of-band verification ("safety number"). */
export function fingerprint(card: Pick<ContactCard, "signPub" | "dhPub">): string {
  const h = toHex(sha256(concat(fromB64u(card.signPub), fromB64u(card.dhPub)))).slice(0, 24);
  return h.match(/.{4}/g)!.join("-");
}

// Serialisation of identities for storage (secret material as base64url).
export interface SerializedIdentity {
  id: string;
  name: string;
  signSk: string;
  dhSk: string;
  createdAt: number;
}

export function serializeIdentity(i: Identity): SerializedIdentity {
  return { id: i.id, name: i.name, signSk: toB64u(i.signing.secretKey), dhSk: toB64u(i.agreement.secretKey), createdAt: i.createdAt };
}

export function deserializeIdentity(s: SerializedIdentity): Identity {
  const signSk = fromB64u(s.signSk);
  const dhSk = fromB64u(s.dhSk);
  const signPk = ed25519.getPublicKey(signSk);
  const id = agentIdFromSigningKey(signPk);
  if (id !== s.id) throw new WhisperError("KEY_MISMATCH", "stored identity is corrupt");
  return {
    id,
    name: s.name,
    signing: { secretKey: signSk, publicKey: signPk },
    agreement: { secretKey: dhSk, publicKey: x25519.getPublicKey(dhSk) },
    createdAt: s.createdAt,
  };
}
