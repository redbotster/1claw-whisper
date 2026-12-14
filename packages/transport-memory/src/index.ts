import type { EnvelopeHandler, HistoryQuery, InboundEnvelope, Transport, TransportStatus, Unsubscribe } from "@1claw/whisper-core";

/** An in-process pub/sub network. Every transport attached to the same bus can reach the others. */
export class MemoryBus {
  private readonly subs = new Map<string, Set<EnvelopeHandler>>();
  private readonly log = new Map<string, Array<{ payload: Uint8Array; at: number; id: string }>>();
  private seq = 0;
  /** Every published envelope, for tests that want to inspect what an observer sees. */
  readonly observed: Array<{ topic: string; payload: Uint8Array }> = [];

  constructor(readonly opts: { retain?: number; latencyMs?: number } = {}) {}

  publish(topic: string, payload: Uint8Array) {
    const id = `mem-${++this.seq}`;
    const at = Date.now();
    this.observed.push({ topic, payload: payload.slice() });
    const entries = this.log.get(topic) ?? [];
    entries.push({ payload: payload.slice(), at, id });
    const retain = this.opts.retain ?? 1000;
    if (entries.length > retain) entries.splice(0, entries.length - retain);
    this.log.set(topic, entries);
    for (const h of [...(this.subs.get(topic) ?? [])]) {
      const env: InboundEnvelope = { topic, payload: payload.slice(), transportId: id, receivedAt: Date.now() };
      // Deliver asynchronously, like a real network.
      setTimeout(() => void Promise.resolve(h(env)).catch(() => {}), this.opts.latencyMs ?? 0);
    }
  }

  subscribe(topic: string, h: EnvelopeHandler): () => void {
    const set = this.subs.get(topic) ?? new Set();
    set.add(h);
    this.subs.set(topic, set);
    return () => set.delete(h);
  }

  history(topic: string, q: HistoryQuery) {
    const entries = (this.log.get(topic) ?? []).filter(
      (e) => (!q.since || e.at >= q.since.getTime()) && (!q.until || e.at <= q.until.getTime()),
    );
    return q.limit === undefined ? entries : entries.slice(-q.limit);
  }
}

export class MemoryTransport implements Transport {
  readonly name: string;
  private started = false;
  private readonly unsubs = new Set<() => void>();

  constructor(
    readonly bus: MemoryBus = new MemoryBus(),
    opts: { name?: string } = {},
  ) {
    this.name = opts.name ?? "memory";
  }

  async start() {
    this.started = true;
  }

  async stop() {
    this.started = false;
    for (const u of this.unsubs) u();
    this.unsubs.clear();
  }

  async publish(topic: string, payload: Uint8Array) {
    if (!this.started) throw new Error("memory transport not started");
    this.bus.publish(topic, payload);
  }

  async subscribe(topic: string, handler: EnvelopeHandler): Promise<Unsubscribe> {
    const u = this.bus.subscribe(topic, handler);
    this.unsubs.add(u);
    return async () => {
      u();
      this.unsubs.delete(u);
    };
  }

  async history(topic: string, q: HistoryQuery, handler: EnvelopeHandler) {
    for (const e of this.bus.history(topic, q)) {
      await handler({ topic, payload: e.payload.slice(), transportId: e.id, receivedAt: Date.now(), historical: true });
    }
  }

  status(): TransportStatus {
    return { connected: this.started, detail: "in-process bus" };
  }
}
