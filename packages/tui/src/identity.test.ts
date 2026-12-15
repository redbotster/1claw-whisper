import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentFromEnv } from "@1claw/whisper-sdk";
import { MemoryTransport } from "@1claw/whisper-transport-memory";
import { checkIdentity, findProfile, lockHolder, readProfileIdentity } from "./identity.js";

async function makeProfile(home: string, profile: string) {
  const a = await agentFromEnv({
    env: { WHISPER_HOME: home, WHISPER_PROFILE: profile, WHISPER_NAME: profile, WHISPER_TRANSPORTS: "memory" },
    transports: { memory: () => new MemoryTransport() },
  });
  return a;
}

describe("agent identity lookup", () => {
  it("finds which local profile holds a published card, and flags mismatches", async () => {
    const home = mkdtempSync(join(tmpdir(), "whisper-id-"));
    const qa = await makeProfile(home, "agent-qa");
    const card = join(home, "qa.card");
    writeFileSync(card, `${qa.cardString}\n`);
    // While running, the store is locked by this process.
    expect(await lockHolder(home, "agent-qa")).toBe(process.pid);
    await qa.stop();
    expect(await lockHolder(home, "agent-qa")).toBeUndefined();

    expect((await readProfileIdentity(home, "agent-qa"))?.id).toBe(qa.id);
    expect(await readProfileIdentity(home, "nope")).toBeUndefined();
    expect(await findProfile(home, qa.id)).toBe("agent-qa");

    // Same profile: a match.
    expect(await checkIdentity({ home, profile: "agent-qa", card })).toMatchObject({ id: qa.id, cardId: qa.id, match: true, foundIn: null });
    // Another profile: not a match, but we know where the identity lives.
    expect(await checkIdentity({ home, profile: "qa", card })).toMatchObject({ id: null, match: false, foundIn: "agent-qa" });
    // A card from another computer: found nowhere.
    const other = await makeProfile(mkdtempSync(join(tmpdir(), "whisper-id2-")), "agent-qa");
    writeFileSync(card, other.cardString);
    await other.stop();
    expect(await checkIdentity({ home, profile: "agent-qa", card })).toMatchObject({ cardId: other.id, match: false, foundIn: null });
  });
});
