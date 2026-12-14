import { scrypt } from "@noble/hashes/scrypt.js";
import { boxOpen, boxSeal, concat, fromUtf8, randomBytes, utf8, WhisperError, type Store } from "@1claw/whisper-core";
import { chmod, mkdir, open as openFile, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const MAGIC = utf8("WSPR\x01");
const SALT_LEN = 16;
const AAD = utf8("whisper/filestore/v1");

export interface FileStoreOptions {
  path: string;
  /** Encrypts the whole store with XChaCha20-Poly1305 under a scrypt-derived key. */
  passphrase?: string;
  /** Raw 32-byte key, instead of a passphrase (e.g. from an OS keychain or KMS). */
  key?: Uint8Array;
  /** Store as plaintext JSON. For local development only. */
  insecurePlaintext?: boolean;
  /** scrypt cost exponent (N = 2^n). Default 16. */
  scryptLogN?: number;
  /** Write debounce. Default 50 ms. */
  flushDelayMs?: number;
  /** Take an exclusive lock file so two processes cannot overwrite each other's state. Default true. */
  lock?: boolean;
}

async function acquireLock(lockPath: string): Promise<() => Promise<void>> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await openFile(lockPath, "wx", 0o600);
      await fh.writeFile(String(process.pid));
      await fh.close();
      return () => unlink(lockPath).catch(() => {});
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number(await readFile(lockPath, "utf8").catch(() => "0"));
      let alive = false;
      try {
        if (pid > 0) {
          process.kill(pid, 0);
          alive = true;
        }
      } catch {
        alive = false;
      }
      if (alive) throw new WhisperError("MALFORMED", `store is in use by process ${pid} (${lockPath})`);
      await unlink(lockPath).catch(() => {}); // stale lock
    }
  }
  throw new WhisperError("MALFORMED", `could not lock ${lockPath}`);
}

/**
 * Encrypted single-file store. The whole store is decrypted into memory on
 * open and written back atomically (temp file + rename, mode 0600).
 */
export class FileStore implements Store {
  private data = new Map<string, unknown>();
  private key?: Uint8Array;
  private salt = randomBytes(SALT_LEN);
  private logN: number;
  private timer?: ReturnType<typeof setTimeout>;
  private writing: Promise<void> = Promise.resolve();
  private unlock?: () => Promise<void>;

  private constructor(private readonly opts: FileStoreOptions) {
    this.logN = opts.scryptLogN ?? 16;
  }

  static async open(opts: FileStoreOptions): Promise<FileStore> {
    if (!opts.passphrase && !opts.key && !opts.insecurePlaintext) {
      throw new WhisperError("MALFORMED", "FileStore needs a passphrase or key (or insecurePlaintext: true)");
    }
    const s = new FileStore(opts);
    if (opts.lock !== false) s.unlock = await acquireLock(`${opts.path}.lock`);
    try {
      await s.load();
    } catch (e) {
      await s.unlock?.();
      throw e;
    }
    return s;
  }

  private derive(salt: Uint8Array, logN: number): Uint8Array {
    if (this.opts.key) {
      if (this.opts.key.length !== 32) throw new WhisperError("MALFORMED", "key must be 32 bytes");
      return this.opts.key;
    }
    return scrypt(utf8(this.opts.passphrase!), salt, { N: 2 ** logN, r: 8, p: 1, dkLen: 32 });
  }

  private async load() {
    let raw: Uint8Array;
    try {
      raw = new Uint8Array(await readFile(this.opts.path));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        if (!this.opts.insecurePlaintext) this.key = this.derive(this.salt, this.logN);
        return;
      }
      throw e;
    }
    let json: string;
    if (raw.length >= MAGIC.length && MAGIC.every((b, i) => raw[i] === b)) {
      if (this.opts.insecurePlaintext && !this.opts.passphrase && !this.opts.key) {
        throw new WhisperError("DECRYPT_FAILED", "store is encrypted; a passphrase or key is required");
      }
      const logN = raw[MAGIC.length]!;
      const salt = raw.subarray(MAGIC.length + 1, MAGIC.length + 1 + SALT_LEN);
      this.salt = salt.slice();
      this.logN = logN;
      this.key = this.derive(this.salt, logN);
      json = fromUtf8(boxOpen(this.key, raw.subarray(MAGIC.length + 1 + SALT_LEN), AAD));
    } else {
      if (!this.opts.insecurePlaintext) throw new WhisperError("DECRYPT_FAILED", "store is plaintext but encryption was requested");
      json = fromUtf8(raw);
    }
    this.data = new Map(Object.entries(JSON.parse(json) as Record<string, unknown>));
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.opts.flushDelayMs ?? 50);
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const snapshot = utf8(JSON.stringify(Object.fromEntries(this.data)));
    const bytes = this.key
      ? concat(MAGIC, new Uint8Array([this.logN]), this.salt, boxSeal(this.key, snapshot, AAD))
      : snapshot;
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(this.opts.path), { recursive: true, mode: 0o700 });
      const tmp = `${this.opts.path}.${process.pid}.tmp`;
      await writeFile(tmp, bytes, { mode: 0o600 });
      await rename(tmp, this.opts.path);
      await chmod(this.opts.path, 0o600).catch(() => {});
    });
    return this.writing;
  }

  async get<T>(key: string): Promise<T | undefined> {
    const v = this.data.get(key);
    return v === undefined ? undefined : structuredClone(v as T);
  }
  async set<T>(key: string, value: T): Promise<void> {
    this.data.set(key, structuredClone(value));
    this.schedule();
  }
  async delete(key: string): Promise<void> {
    if (this.data.delete(key)) this.schedule();
  }
  async list<T>(prefix: string): Promise<Array<[string, T]>> {
    return [...this.data.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => [k, structuredClone(v as T)]);
  }
  async close(): Promise<void> {
    if (this.timer) await this.flush();
    await this.writing;
    await this.unlock?.();
    this.unlock = undefined;
  }
}
