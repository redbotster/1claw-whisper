/**
 * A minimal async key-value store. The SDK keeps identity, contacts, groups
 * and message history in it. Use MemoryStore for tests, FileStore (in the
 * SDK) for encrypted local persistence, or plug in your own (SQLite, KMS,
 * a secrets vault).
 */
export interface Store {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  /** Returns every entry whose key starts with `prefix`. */
  list<T = unknown>(prefix: string): Promise<Array<[string, T]>>;
  close?(): Promise<void>;
}

export class MemoryStore implements Store {
  private readonly data = new Map<string, string>();

  async get<T>(key: string): Promise<T | undefined> {
    const v = this.data.get(key);
    return v === undefined ? undefined : (JSON.parse(v) as T);
  }
  async set<T>(key: string, value: T): Promise<void> {
    this.data.set(key, JSON.stringify(value));
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
  async list<T>(prefix: string): Promise<Array<[string, T]>> {
    const out: Array<[string, T]> = [];
    for (const [k, v] of this.data) if (k.startsWith(prefix)) out.push([k, JSON.parse(v) as T]);
    return out.sort(([a], [b]) => (a < b ? -1 : 1));
  }
}
