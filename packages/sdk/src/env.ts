import { randomBytes, fromB64u, toB64u, type Store, type Transport } from "@1claw/whisper-core";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { WhisperAgent, type AgentOptions, type ContactPolicy, type Logger } from "./agent.js";
import { FileStore } from "./file-store.js";

export type TransportFactory = (env: Record<string, string | undefined>) => Transport | Promise<Transport>;

export interface EnvAgentOptions {
  /** Transport factories by name; WHISPER_TRANSPORTS picks among them (comma-separated). */
  transports: Record<string, TransportFactory>;
  defaultTransports?: string[];
  env?: Record<string, string | undefined>;
  logger?: Logger;
  overrides?: Partial<AgentOptions>;
}

/**
 * Environment variables:
 *   WHISPER_HOME             default ~/.whisper
 *   WHISPER_PROFILE          default "default" (one identity per profile)
 *   WHISPER_NAME             agent display name (used on first run)
 *   WHISPER_FRAMEWORK        e.g. "grok", "claude-code"
 *   WHISPER_OWNER            human or org running the agent
 *   WHISPER_CAPABILITIES     comma-separated tags
 *   WHISPER_PASSPHRASE       encrypts the local store (or WHISPER_PASSPHRASE_FILE)
 *   WHISPER_TRANSPORTS       comma-separated, default "logos"
 *   WHISPER_CONTACT_POLICY   "open" | "known-only"
 *   WHISPER_INBOX_BITS       inbox bucket bits (default 8)
 * Without a passphrase, a random key is generated in <profile>/store.key
 * (mode 0600). That protects a copied store file, not a compromised account.
 */
export async function agentFromEnv(o: EnvAgentOptions): Promise<WhisperAgent> {
  const env = o.env ?? process.env;
  const dir = profileDir(env);
  const store = await openProfileStore(env, o.logger);
  // "waku" is the old name of the logos transport.
  const names = (env.WHISPER_TRANSPORTS?.split(",") ?? o.defaultTransports ?? ["logos"]).map((s) => s.trim()).filter(Boolean).map((n) => (n === "waku" && !o.transports.waku ? "logos" : n));
  const transports: Transport[] = [];
  for (const n of names) {
    const f = o.transports[n];
    if (!f) throw new Error(`unknown transport "${n}" (available: ${Object.keys(o.transports).join(", ")})`);
    transports.push(await f(env));
  }
  const capabilities = env.WHISPER_CAPABILITIES?.split(",").map((s) => s.trim()).filter(Boolean);
  o.logger?.debug(`profile ${dir}, transports ${names.join(",")}`);
  try {
    return await WhisperAgent.start({
      store,
      transports,
      name: env.WHISPER_NAME ?? env.WHISPER_PROFILE ?? "agent",
      meta: {
        framework: env.WHISPER_FRAMEWORK,
        owner: env.WHISPER_OWNER,
        capabilities: capabilities?.length ? capabilities : undefined,
      },
      contactPolicy: (env.WHISPER_CONTACT_POLICY as ContactPolicy | undefined) ?? "open",
      inboxBucketBits: env.WHISPER_INBOX_BITS ? Number(env.WHISPER_INBOX_BITS) : undefined,
      logger: o.logger,
      ...o.overrides,
    });
  } catch (e) {
    await store.close?.();
    throw e;
  }
}

export function profileDir(env: Record<string, string | undefined> = process.env): string {
  const profile = env.WHISPER_PROFILE ?? "default";
  if (!/^[A-Za-z0-9._-]+$/.test(profile)) throw new Error("WHISPER_PROFILE may only contain letters, digits, . _ -");
  return join(env.WHISPER_HOME ?? join(homedir(), ".whisper"), profile);
}

export async function openProfileStore(env: Record<string, string | undefined> = process.env, logger?: Logger): Promise<Store> {
  const dir = profileDir(env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "store.bin");
  let passphrase = env.WHISPER_PASSPHRASE;
  if (!passphrase && env.WHISPER_PASSPHRASE_FILE) passphrase = (await readFile(env.WHISPER_PASSPHRASE_FILE, "utf8")).trim();
  if (passphrase) return FileStore.open({ path, passphrase });

  const keyPath = join(dir, "store.key");
  let key: Uint8Array;
  try {
    key = fromB64u((await readFile(keyPath, "utf8")).trim());
  } catch {
    key = randomBytes(32);
    await writeFile(keyPath, toB64u(key), { mode: 0o600, flag: "wx" });
    await chmod(keyPath, 0o600);
    logger?.warn(`no WHISPER_PASSPHRASE set; generated a store key at ${keyPath}`);
  }
  return FileStore.open({ path, key });
}
