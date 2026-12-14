import { describe, expect, it } from "vitest";
import {
  createCard, decodeCard, encodeCard, generateIdentity, newGroupSecret, newMessageId, openDirect, openGroup,
  pad, sealDirect, sealGroup, unpad, groupTopicFor, fromB64u, toB64u, fromUtf8, utf8, canonicalJson,
  signGroupMessage, verifyGroupMessage, openGroupSigned,
  type WhisperMessage,
} from "./index.js";

const alice = generateIdentity("alice");
const bob = generateIdentity("bob");
const eve = generateIdentity("eve");
const aliceCard = createCard(alice, { meta: { framework: "grok" } });
const bobCard = createCard(bob);

const dm = (from = alice.id, to = bob.id, body: unknown = "hi"): WhisperMessage => ({
  v: 1, id: newMessageId(), ts: Date.now(), from, to: { kind: "dm", id: to }, type: "text", body,
});

describe("bytes", () => {
  it("base64url round-trips all lengths", () => {
    for (let n = 0; n < 40; n++) {
      const b = crypto.getRandomValues(new Uint8Array(n));
      expect(fromB64u(toB64u(b))).toEqual(b);
      expect(toB64u(b)).toBe(Buffer.from(b).toString("base64url"));
    }
  });
  it("canonical json sorts keys", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }], u: undefined })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
  });
  it("pads to power-of-two buckets", () => {
    expect(pad(new Uint8Array(10)).length).toBe(256);
    expect(pad(new Uint8Array(300)).length).toBe(512);
    expect(fromUtf8(unpad(pad(utf8("hello"))))).toBe("hello");
  });
});

describe("contact cards", () => {
  it("encode/decode and verify", () => {
    const c = decodeCard(encodeCard(aliceCard));
    expect(c.id).toBe(alice.id);
    expect(c.meta?.framework).toBe("grok");
  });
  it("rejects tampered cards", () => {
    expect(() => decodeCard({ ...aliceCard, name: "mallory" })).toThrow(/signature/);
    expect(() => decodeCard({ ...aliceCard, dhPub: bobCard.dhPub })).toThrow(/signature/);
    // Eve re-signs with her own key but claims Alice's id.
    const forged = { ...createCard(eve), id: alice.id };
    expect(() => decodeCard(forged)).toThrow(/id does not match/);
  });
});

describe("direct messages", () => {
  it("seal/open round-trip with sender authentication", () => {
    const m = dm(alice.id, bob.id, { hello: "world" });
    const opened = openDirect(bob, sealDirect(alice, aliceCard, bobCard, m));
    expect(opened?.message).toEqual(m);
    expect(opened?.senderCard.id).toBe(alice.id);
  });
  it("is unreadable by others (returns null, no throw)", () => {
    expect(openDirect(eve, sealDirect(alice, aliceCard, bobCard, dm()))).toBeNull();
  });
  it("detects tampering", () => {
    const wire = sealDirect(alice, aliceCard, bobCard, dm());
    for (const i of [1, 5, 40, wire.length - 1]) {
      const t = wire.slice();
      t[i]! ^= 1;
      expect(openDirect(bob, t)).toBeNull();
    }
  });
  it("same-length ciphertexts for similar-size messages", () => {
    const a = sealDirect(alice, aliceCard, bobCard, dm(alice.id, bob.id, "a"));
    const b = sealDirect(alice, aliceCard, bobCard, dm(alice.id, bob.id, "a".repeat(100)));
    expect(a.length).toBe(b.length);
  });
  it("refuses to seal a message claiming another sender", () => {
    expect(() => sealDirect(eve, createCard(eve), bobCard, dm(alice.id, bob.id))).toThrow();
  });
});

describe("groups", () => {
  const key = { groupId: "g1", epoch: 3, secret: newGroupSecret() };
  const gm = (from = alice.id): WhisperMessage => ({
    v: 1, id: newMessageId(), ts: Date.now(), from, to: { kind: "group", id: "g1", epoch: 3 }, type: "text", body: "yo",
  });
  it("round-trips", () => {
    const m = gm();
    expect(openGroup(key, sealGroup(alice, key, m))).toEqual(m);
  });
  it("other epochs and secrets cannot open", () => {
    const wire = sealGroup(alice, key, gm());
    expect(openGroup({ ...key, epoch: 4 }, wire)).toBeNull();
    expect(openGroup({ ...key, secret: newGroupSecret() }, wire)).toBeNull();
  });
  it("topic changes per epoch", () => {
    expect(groupTopicFor(key)).not.toBe(groupTopicFor({ ...key, epoch: 4 }));
  });

  it("group signatures verify without the key and catch tampering", () => {
    const alice = generateIdentity("alice");
    const key = { groupId: "g1", epoch: 3, secret: newGroupSecret() };
    const m = { v: 1 as const, id: newMessageId(), ts: Date.now(), from: alice.id, to: { kind: "group" as const, id: "g1", epoch: 3 }, type: "text", body: { text: "hi" } };
    const sig = signGroupMessage(alice, m);
    expect(openGroupSigned(key, sealGroup(alice, key, m))?.sig).toBe(sig);
    expect(verifyGroupMessage(m, sig).id).toBe(m.id);
    expect(() => verifyGroupMessage({ ...m, body: { text: "forged" } }, sig)).toThrow();
    expect(() => verifyGroupMessage({ ...m, to: { ...m.to, id: "other" } }, sig)).toThrow();
  });
});

