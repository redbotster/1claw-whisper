import type { EnvelopeHandler, InboundEnvelope, Transport, TransportStatus, Unsubscribe } from "./transport.js";

/**
 * Shares one transport (one network connection) between several agents in the same process.
 * Each agent gets its own view. The hub subscribes to each topic once, fans incoming envelopes out
 * to every view subscribed to it, and delivers local publishes to local subscribers directly, so
 * agents in one process hear each other even when the network doesn't echo a node's own messages.
 * Agents drop the duplicate when the network echo arrives too.
 */
export class TransportHub {
  private starts = 0;
  private starting?: Promise<void>;
  private readonly topics = new Map<string, { handlers: Set<EnvelopeHandler>; unsub: Promise<Unsubscribe> }>();

  constructor(readonly inner: Transport) {}

  view(): Transport {
    const mine = new Set<{ topic: string; handler: EnvelopeHandler }>();
    let started = false;
    const hub = this;
    return {
      name: this.inner.name,
      async start() {
        if (started) return;
        started = true;
        await hub.acquire();
      },
      async stop() {
        if (!started) return;
        started = false;
        for (const s of [...mine]) await hub.unsubscribe(s.topic, s.handler);
        mine.clear();
        await hub.release();
      },
      async publish(topic, payload) {
        await hub.inner.publish(topic, payload);
        hub.fanout({ topic, payload, receivedAt: Date.now() });
      },
      async subscribe(topic, handler) {
        const entry = { topic, handler };
        mine.add(entry);
        await hub.subscribe(topic, handler);
        return async () => {
          if (!mine.delete(entry)) return;
          await hub.unsubscribe(topic, handler);
        };
      },
      ...(this.inner.history ? { history: (topic, q, h) => hub.inner.history!(topic, q, h) } : {}),
      status: (): TransportStatus => this.inner.status?.() ?? { connected: this.starts > 0 },
    } satisfies Transport;
  }

  /** Number of views currently started. */
  get users(): number {
    return this.starts;
  }

  private async acquire() {
    this.starts++;
    if (!this.starting) this.starting = this.inner.start();
    try {
      await this.starting;
    } catch (e) {
      this.starts--;
      this.starting = undefined;
      throw e;
    }
  }

  private async release() {
    if (--this.starts > 0) return;
    this.starting = undefined;
    for (const t of this.topics.values()) await (await t.unsub)().catch(() => {});
    this.topics.clear();
    await this.inner.stop();
  }

  private fanout(env: InboundEnvelope) {
    for (const h of this.topics.get(env.topic)?.handlers ?? []) void Promise.resolve(h(env)).catch(() => {});
  }

  private async subscribe(topic: string, handler: EnvelopeHandler) {
    let t = this.topics.get(topic);
    if (!t) {
      const handlers = new Set<EnvelopeHandler>();
      t = { handlers, unsub: this.inner.subscribe(topic, (env) => this.fanout(env)) };
      this.topics.set(topic, t);
      try {
        await t.unsub;
      } catch (e) {
        this.topics.delete(topic);
        throw e;
      }
    }
    t.handlers.add(handler);
  }

  private async unsubscribe(topic: string, handler: EnvelopeHandler) {
    const t = this.topics.get(topic);
    if (!t) return;
    t.handlers.delete(handler);
    if (t.handlers.size) return;
    this.topics.delete(topic);
    await (await t.unsub)().catch(() => {});
  }
}
