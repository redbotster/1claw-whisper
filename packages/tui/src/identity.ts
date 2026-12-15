// Which Whisper identity will an agent use on this computer, and is it the one its team knows?
//
//   node identity.js --profile P [--home DIR] [--card FILE]
//
// Prints one JSON line: { host, profile, id, cardId, match, foundIn, lockPid }.
// - id: the identity stored in profile P (null if P has none yet; a new one would be created).
// - cardId: the id in FILE (a published contact card), if given and readable.
// - foundIn: another local profile that holds cardId, if P doesn't.
// - lockPid: a live process holding P's store (an agent or TUI already using it).
import { readdir, readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { decodeCard, fromB64u } from "@1claw/whisper-core";
import { FileStore } from "@1claw/whisper-sdk";

export interface ProfileIdentity {
  id: string;
  name: string;
  createdAt: number;
}

/** Reads a profile's identity without locking it. Undefined if it has none (or is passphrase-protected). */
export async function readProfileIdentity(home: string, profile: string): Promise<ProfileIdentity | undefined> {
  const dir = join(home, profile);
  try {
    const key = fromB64u((await readFile(join(dir, "store.key"), "utf8")).trim());
    const store = await FileStore.open({ path: join(dir, "store.bin"), key, lock: false });
    const s = await store.get<ProfileIdentity>("identity");
    return s ? { id: s.id, name: s.name, createdAt: s.createdAt } : undefined;
  } catch {
    return undefined;
  }
}

/** The local profile whose identity is `agentId`, if any. */
export async function findProfile(home: string, agentId: string): Promise<string | undefined> {
  const entries = await readdir(home, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (e.isDirectory() && (await readProfileIdentity(home, e.name))?.id === agentId) return e.name;
  }
  return undefined;
}

/** The pid of a live process holding the profile's store lock. */
export async function lockHolder(home: string, profile: string): Promise<number | undefined> {
  const pid = Number(await readFile(join(home, profile, "store.bin.lock"), "utf8").catch(() => "0"));
  if (!(pid > 0)) return undefined;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return undefined;
  }
}

export async function checkIdentity(o: { home: string; profile: string; card?: string }) {
  const mine = await readProfileIdentity(o.home, o.profile);
  let cardId: string | undefined;
  if (o.card) cardId = await readFile(o.card, "utf8").then((t) => decodeCard(t.trim()).id).catch(() => undefined);
  const match = !!cardId && mine?.id === cardId;
  const foundIn = cardId && !match ? await findProfile(o.home, cardId) : undefined;
  return {
    host: hostname(),
    profile: o.profile,
    id: mine?.id ?? null,
    cardId: cardId ?? null,
    match,
    foundIn: foundIn ?? null,
    lockPid: (await lockHolder(o.home, o.profile)) ?? null,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const profile = arg("profile");
  if (!profile) {
    process.stderr.write("usage: identity.js --profile P [--home DIR] [--card FILE]\n");
    process.exit(2);
  }
  const home = arg("home") ?? process.env.WHISPER_HOME ?? join(homedir(), ".whisper");
  console.log(JSON.stringify(await checkIdentity({ home, profile, card: arg("card") })));
}
