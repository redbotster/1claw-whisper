import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalJson, concat, fromB64u, fromUtf8, randomBytes, toB64u, toHex, utf8 } from "./bytes.js";
import { WhisperError } from "./errors.js";
import { decodeCard, signingKeyFromAgentId, type ContactCard, type Identity } from "./identity.js";
import { MESSAGE_TYPE_RE, type WhisperMessage } from "./message.js";

export const WIRE_VERSION = 1;
const KIND_DM = 1;
const KIND_GROUP = 2;
const NONCE_LEN = 24;
/** Largest plaintext we will seal; keeps sealed messages inside Logos's ~150 KiB limit. */
export const MAX_PLAINTEXT = 120 * 1024;
const MIN_PAD = 256;

const info = (s: string) => utf8(s);

// ---------------------------------------------------------------- padding
/** Pads to the next power-of-two bucket (min 256 B) so ciphertext length leaks little. */
export function pad(data: Uint8Array): Uint8Array {
  if (data.length > MAX_PLAINTEXT) throw new WhisperError("TOO_LARGE", `message exceeds ${MAX_PLAINTEXT} bytes`);
  const needed = data.length + 4;
  let size = MIN_PAD;
  while (size < needed) size *= 2;
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, data.length);
  out.set(data, 4);
  return out;
}

export function unpad(padded: Uint8Array): Uint8Array {
  if (padded.length < 4) throw new WhisperError("MALFORMED", "padding");
  const len = new DataView(padded.buffer, padded.byteOffset, padded.byteLength).getUint32(0);
  if (len > padded.length - 4) throw new WhisperError("MALFORMED", "padding length");
  return padded.subarray(4, 4 + len);
}

// ---------------------------------------------------------------- signing
interface SealedPayload {
  m: WhisperMessage;
  sig: string;
  /** Sender's card, included in DMs so the recipient can reply and pin keys. */
  card?: ContactCard;
}

function signMessage(m: WhisperMessage, context: Uint8Array, signSk: Uint8Array): string {
  return toB64u(ed25519.sign(concat(context, utf8(canonicalJson(m))), signSk));
}

function verifyMessageSig(m: WhisperMessage, sig: string, context: Uint8Array): void {
  let ok = false;
  try {
    ok = ed25519.verify(fromB64u(sig), concat(context, utf8(canonicalJson(m))), signingKeyFromAgentId(m.from));
  } catch {
    ok = false;
  }
  if (!ok) throw new WhisperError("BAD_SIGNATURE", "message signature invalid");
}

function validateMessage(m: unknown): WhisperMessage {
  const x = m as WhisperMessage;
  if (
    !x ||
    x.v !== 1 ||
    typeof x.id !== "string" ||
    typeof x.ts !== "number" ||
    typeof x.from !== "string" ||
    typeof x.type !== "string" ||
    !MESSAGE_TYPE_RE.test(x.type) ||
    !x.to ||
    typeof x.to.id !== "string" ||
    (x.to.kind !== "dm" && x.to.kind !== "group")
  ) {
    throw new WhisperError("MALFORMED", "malformed message");
  }
  return x;
}

export function newMessageId(): string {
  return toB64u(randomBytes(16));
}

// ---------------------------------------------------------------- direct messages
/*
 * DM wire format:   [v:1][kind=1][ephPub:32][nonce:24][ciphertext]
 *
 * key = HKDF-SHA256(X25519(eph, recipient.dh), salt = ephPub || recipientDhPub)
 * The header is AEAD associated data. The sender is hidden inside the
 * ciphertext ("sealed sender") and authenticated by an Ed25519 signature
 * that binds the message to this ephemeral key and this recipient, so a
 * signed message cannot be re-sealed and replayed to someone else.
 */
function dmContext(ephPub: Uint8Array, recipientDh: Uint8Array) {
  return concat(info("whisper/dm/sig/v1"), ephPub, recipientDh);
}

export function sealDirect(sender: Identity, senderCard: ContactCard, recipient: ContactCard, m: WhisperMessage): Uint8Array {
  validateMessage(m);
  if (m.from !== sender.id || m.to.kind !== "dm" || m.to.id !== recipient.id) {
    throw new WhisperError("MALFORMED", "message addressing does not match sender/recipient");
  }
  const recipientDh = fromB64u(recipient.dhPub);
  const ephSk = x25519.utils.randomSecretKey();
  const ephPub = x25519.getPublicKey(ephSk);
  const shared = x25519.getSharedSecret(ephSk, recipientDh);
  const key = hkdf(sha256, shared, concat(ephPub, recipientDh), info("whisper/dm/key/v1"), 32);
  const payload: SealedPayload = { m, sig: signMessage(m, dmContext(ephPub, recipientDh), sender.signing.secretKey), card: senderCard };
  const header = concat(new Uint8Array([WIRE_VERSION, KIND_DM]), ephPub);
  const nonce = randomBytes(NONCE_LEN);
  const ct = xchacha20poly1305(key, nonce, header).encrypt(pad(utf8(JSON.stringify(payload))));
  shared.fill(0);
  key.fill(0);
  ephSk.fill(0);
  return concat(header, nonce, ct);
}

export interface OpenedDirect {
  message: WhisperMessage;
  senderCard: ContactCard;
}

/** Returns null when the envelope is not addressed to us (expected in shared inbox buckets). */
export function openDirect(me: Identity, wire: Uint8Array): OpenedDirect | null {
  if (wire.length < 2 + 32 + NONCE_LEN + 16 || wire[0] !== WIRE_VERSION || wire[1] !== KIND_DM) return null;
  const header = wire.subarray(0, 34);
  const ephPub = wire.subarray(2, 34);
  const nonce = wire.subarray(34, 34 + NONCE_LEN);
  const ct = wire.subarray(34 + NONCE_LEN);
  let plain: Uint8Array;
  try {
    const shared = x25519.getSharedSecret(me.agreement.secretKey, ephPub);
    const key = hkdf(sha256, shared, concat(ephPub, me.agreement.publicKey), info("whisper/dm/key/v1"), 32);
    plain = xchacha20poly1305(key, nonce, header).decrypt(ct);
  } catch {
    return null; // not for us, or tampered with
  }
  let payload: SealedPayload;
  try {
    payload = JSON.parse(fromUtf8(unpad(plain)));
  } catch {
    throw new WhisperError("MALFORMED", "undecodable payload");
  }
  const message = validateMessage(payload.m);
  if (!payload.card) throw new WhisperError("MALFORMED", "direct message without sender card");
  const senderCard = decodeCard(payload.card);
  if (senderCard.id !== message.from) throw new WhisperError("KEY_MISMATCH", "sender card does not match message sender");
  if (message.to.kind !== "dm" || message.to.id !== me.id) throw new WhisperError("MALFORMED", "message not addressed to this agent");
  verifyMessageSig(message, payload.sig, dmContext(ephPub, me.agreement.publicKey));
  return { message, senderCard };
}

// ---------------------------------------------------------------- groups
/*
 * Group wire format: [v:1][kind=2][epoch:u32][nonce:24][ciphertext]
 *
 * Every group epoch has a fresh random 32-byte secret, handed out to
 * members over encrypted DMs. Removing a member starts a new epoch, so
 * they cannot read later traffic. The content topic is derived from the
 * epoch secret too, so outsiders cannot link a group's traffic across
 * epochs. Each message is signed by its sender, and recipients check the
 * sender is a current member.
 */
export interface GroupEpochKey {
  groupId: string;
  epoch: number;
  secret: Uint8Array;
}

function groupMessageKey(k: GroupEpochKey) {
  return hkdf(sha256, k.secret, utf8(k.groupId), info(`whisper/group/key/v1/${k.epoch}`), 32);
}

export function groupTopicFor(k: GroupEpochKey): string {
  return `group-${toHex(hkdf(sha256, k.secret, utf8(k.groupId), info(`whisper/group/topic/v1/${k.epoch}`), 16))}`;
}

function groupContext(groupId: string, epoch: number) {
  return concat(info("whisper/group/sig/v1/"), utf8(groupId), info(`/${epoch}`));
}

const epochBytes = (epoch: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, epoch);
  return b;
};

export function sealGroup(sender: Identity, key: GroupEpochKey, m: WhisperMessage): Uint8Array {
  validateMessage(m);
  if (m.from !== sender.id || m.to.kind !== "group" || m.to.id !== key.groupId || m.to.epoch !== key.epoch) {
    throw new WhisperError("MALFORMED", "message addressing does not match group key");
  }
  const payload: SealedPayload = { m, sig: signGroupMessage(sender, m) };
  const header = concat(new Uint8Array([WIRE_VERSION, KIND_GROUP]), epochBytes(key.epoch));
  const nonce = randomBytes(NONCE_LEN);
  const ct = xchacha20poly1305(groupMessageKey(key), nonce, header).encrypt(pad(utf8(JSON.stringify(payload))));
  return concat(header, nonce, ct);
}

export function peekGroupEpoch(wire: Uint8Array): number | null {
  if (wire.length < 6 || wire[0] !== WIRE_VERSION || wire[1] !== KIND_GROUP) return null;
  return new DataView(wire.buffer, wire.byteOffset, wire.byteLength).getUint32(2);
}

/**
 * Signs a group message. The signature binds the group id and epoch and is
 * verifiable by anyone from the sender's id alone, so members can forward
 * past messages (history sync) without being able to forge them.
 */
export function signGroupMessage(sender: Identity, m: WhisperMessage): string {
  if (m.from !== sender.id || m.to.kind !== "group") throw new WhisperError("MALFORMED", "not a group message from this identity");
  return signMessage(m, groupContext(m.to.id, m.to.epoch), sender.signing.secretKey);
}

/** Throws unless `sig` is the sender's signature over this group message. Needs no group key. */
export function verifyGroupMessage(m: unknown, sig: string): WhisperMessage {
  const message = validateMessage(m);
  if (message.to.kind !== "group") throw new WhisperError("MALFORMED", "not a group message");
  if (typeof sig !== "string") throw new WhisperError("BAD_SIGNATURE", "missing signature");
  verifyMessageSig(message, sig, groupContext(message.to.id, message.to.epoch));
  return message;
}

/** Returns null when the envelope was not sealed with this key. Signature and addressing are checked. */
export function openGroup(key: GroupEpochKey, wire: Uint8Array): WhisperMessage | null {
  return openGroupSigned(key, wire)?.message ?? null;
}

/** Like openGroup, but also returns the sender's signature so the message can be forwarded verifiably. */
export function openGroupSigned(key: GroupEpochKey, wire: Uint8Array): { message: WhisperMessage; sig: string } | null {
  if (peekGroupEpoch(wire) !== key.epoch || wire.length < 6 + NONCE_LEN + 16) return null;
  const header = wire.subarray(0, 6);
  const nonce = wire.subarray(6, 6 + NONCE_LEN);
  let plain: Uint8Array;
  try {
    plain = xchacha20poly1305(groupMessageKey(key), nonce, header).decrypt(wire.subarray(6 + NONCE_LEN));
  } catch {
    return null;
  }
  let payload: SealedPayload;
  try {
    payload = JSON.parse(fromUtf8(unpad(plain)));
  } catch {
    throw new WhisperError("MALFORMED", "undecodable payload");
  }
  const message = validateMessage(payload.m);
  if (message.to.kind !== "group" || message.to.id !== key.groupId || message.to.epoch !== key.epoch) {
    throw new WhisperError("MALFORMED", "group message addressing mismatch");
  }
  verifyMessageSig(message, payload.sig, groupContext(key.groupId, key.epoch));
  return { message, sig: payload.sig };
}

export function newGroupSecret(): Uint8Array {
  return randomBytes(32);
}

// ---------------------------------------------------------------- at-rest encryption
/** Symmetric box for local storage: [nonce:24][ciphertext]. */
export function boxSeal(key: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array): Uint8Array {
  const nonce = randomBytes(NONCE_LEN);
  return concat(nonce, xchacha20poly1305(key, nonce, aad).encrypt(plaintext));
}

export function boxOpen(key: Uint8Array, sealed: Uint8Array, aad?: Uint8Array): Uint8Array {
  try {
    return xchacha20poly1305(key, sealed.subarray(0, NONCE_LEN), aad).decrypt(sealed.subarray(NONCE_LEN));
  } catch {
    throw new WhisperError("DECRYPT_FAILED", "could not decrypt (wrong passphrase or corrupted data)");
  }
}
