import { boxOpen, boxSeal, decodeCard, encodeCard, fromB64u, fromUtf8, randomBytes, toB64u, toHex, utf8, WhisperError, type ContactCard } from "@1claw/whisper-core";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { Contact, WhisperAgent } from "./agent.js";
import type { InviteBody } from "./protocol.js";

/**
 * Invite codes: pair two agents (or two machines' worth of agents) without copying contact cards.
 *
 * The inviter makes a short one-time code and shares it out of band (chat, voice, a terminal). Both
 * sides derive a rendezvous topic and a symmetric key from it. The joiner posts its card(s) there,
 * sealed; the inviter checks them, adds the joiner as a verified contact and answers with its own.
 * The network only sees ciphertext on a random-looking topic. The code carries 80 bits, so it can't be
 * guessed offline, and it works once: after the first joiner, other cards are ignored. It expires
 * (default 24 h). Pending invites survive restarts.
 */

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32
const AAD = utf8("whisper/invite/v1");
const CODE_BYTES = 10;

export interface InviteOptions {
  /** Shown to the joiner, e.g. the project name. */
  label?: string;
  /** Default 24 h. */
  ttlMs?: number;
  /** More cards to hand the joiner after ours, e.g. teammates hosted on this machine. */
  share?: ContactCard[];
}

export interface InviteResult {
  /** The other side's agent, now a verified contact. */
  peer: Contact;
  /** Every card the other side handed over: its own first. */
  cards: ContactCard[];
  label?: string;
}

interface StoredInvite {
  key: string;
  topic: string;
  expiresAt: number;
  label?: string;
  share: string[];
  usedBy?: string;
}

const storeKey = (topic: string) => `invite/${topic}`;

export function formatCode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out.match(/.{1,4}/g)!.join("-");
}

export function parseCode(code: string): Uint8Array {
  const s = code.toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
  if (s.length !== 16) throw new WhisperError("MALFORMED", "an invite code has 16 characters, like 7K3Q-9MPA-2HZT-4WEB");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new WhisperError("MALFORMED", `invalid character "${ch}" in invite code`);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out.slice(0, CODE_BYTES));
}

function derive(codeBytes: Uint8Array) {
  const k = hkdf(sha256, codeBytes, utf8("whisper/invite/v1"), utf8("rendezvous"), 64);
  return { topic: `invite-${toHex(k.slice(0, 12))}`, key: k.slice(32, 64) };
}

const seal = (key: Uint8Array, b: InviteBody) => boxSeal(key, utf8(JSON.stringify(b)), AAD);
function open(key: Uint8Array, payload: Uint8Array): InviteBody | undefined {
  try {
    const b = JSON.parse(fromUtf8(boxOpen(key, payload, AAD))) as InviteBody;
    return (b.t === "join" || b.t === "welcome") && Array.isArray(b.cards) && b.cards.length ? b : undefined;
  } catch {
    return undefined;
  }
}

const listening = new WeakMap<WhisperAgent, Map<string, () => Promise<void>>>();

async function listen(agent: WhisperAgent, inv: StoredInvite) {
  const subs = listening.get(agent) ?? new Map();
  listening.set(agent, subs);
  if (subs.has(inv.topic) || inv.expiresAt <= Date.now()) return;
  const key = fromB64u(inv.key);
  const unsub = await agent.subscribeRaw(inv.topic, (payload) => {
    void (async () => {
      const b = open(key, payload);
      if (b?.t !== "join") return;
      const cards = b.cards.map((c) => decodeCard(c));
      const peer = cards[0]!;
      const cur = (await agent.store.get<StoredInvite>(storeKey(inv.topic))) ?? inv;
      if (cur.usedBy && cur.usedBy !== peer.id) return; // already used by someone else
      if (cur.expiresAt <= Date.now()) return;
      const first = !cur.usedBy;
      if (first) await agent.store.set(storeKey(inv.topic), { ...cur, usedBy: peer.id });
      const contact = await agent.addContact(peer, { trust: "verified" });
      // Answer every join (the joiner retries until it hears back).
      await agent
        .publishRaw(inv.topic, seal(key, { t: "welcome", cards: [agent.cardString, ...cur.share], label: cur.label, nonce: toB64u(randomBytes(8)) }))
        .catch(() => {});
      if (first) agent.emitInvite({ peer: contact, cards, label: cur.label });
    })().catch(() => {});
  });
  subs.set(inv.topic, unsub);
  const t = setTimeout(() => void stopListening(agent, inv.topic), Math.min(inv.expiresAt - Date.now(), 2 ** 31 - 1));
  t.unref?.();
}

async function stopListening(agent: WhisperAgent, topic: string) {
  const u = listening.get(agent)?.get(topic);
  listening.get(agent)?.delete(topic);
  await u?.();
}

/** Makes a one-time invite code and starts listening for the joiner. Await `joined` for the result. */
export async function createInvite(agent: WhisperAgent, o: InviteOptions = {}): Promise<{ code: string; expiresAt: number; joined: Promise<InviteResult> }> {
  const bytes = randomBytes(CODE_BYTES);
  const { topic, key } = derive(bytes);
  const inv: StoredInvite = {
    key: toB64u(key),
    topic,
    expiresAt: Date.now() + (o.ttlMs ?? 24 * 3600_000),
    label: o.label,
    share: (o.share ?? []).filter((c) => c.id !== agent.id).map(encodeCard),
  };
  await agent.store.set(storeKey(topic), inv);
  const joined = new Promise<InviteResult>((resolve) => {
    const off = agent.on("invite", (e) => {
      void agent.store.get<StoredInvite>(storeKey(topic)).then((cur) => {
        if (cur?.usedBy === e.peer.card.id) {
          off();
          resolve(e);
        }
      });
    });
  });
  await listen(agent, inv);
  return { code: formatCode(bytes), expiresAt: inv.expiresAt, joined };
}

/** Resumes listening for invites created before a restart. Call once after the agent starts. */
export async function resumeInvites(agent: WhisperAgent): Promise<number> {
  let n = 0;
  for (const [k, inv] of await agent.store.list<StoredInvite>("invite/")) {
    if (inv.expiresAt <= Date.now() || inv.usedBy) {
      if (inv.expiresAt <= Date.now()) await agent.store.delete(k);
      continue;
    }
    await listen(agent, inv);
    n++;
  }
  return n;
}

/** Joins with an invite code: hands over our card(s), adds the inviter as a verified contact. */
export async function acceptInvite(agent: WhisperAgent, code: string, o: { share?: ContactCard[]; timeoutMs?: number; retryMs?: number } = {}): Promise<InviteResult> {
  const { topic, key } = derive(parseCode(code));
  const body: InviteBody = { t: "join", cards: [agent.cardString, ...(o.share ?? []).filter((c) => c.id !== agent.id).map(encodeCard)], nonce: "" };
  let unsub: (() => Promise<void>) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    return await new Promise<InviteResult>((resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new WhisperError("TIMEOUT", "no answer to the invite code: check it, and that the inviting side is running")),
        o.timeoutMs ?? 10 * 60_000,
      );
      deadline.unref?.();
      void agent
        .subscribeRaw(topic, (payload) => {
          const b = open(key, payload);
          if (b?.t !== "welcome") return;
          void (async () => {
            const cards = b.cards.map((c) => decodeCard(c));
            const peer = await agent.addContact(cards[0]!, { trust: "verified" });
            clearTimeout(deadline);
            resolve({ peer, cards, label: b.label });
          })().catch(reject);
        })
        .then((u) => {
          unsub = u;
          const send = () => void agent.publishRaw(topic, seal(key, { ...body, nonce: toB64u(randomBytes(8)) })).catch(() => {});
          send();
          timer = setInterval(send, o.retryMs ?? 3000);
          timer.unref?.();
        }, reject);
    });
  } finally {
    clearInterval(timer);
    await unsub?.();
  }
}
