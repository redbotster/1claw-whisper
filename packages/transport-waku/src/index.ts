import {
  createLightNode,
  Protocols,
  type CreateNodeOptions,
  type IDecodedMessage,
  type IDecoder,
  type LightNode,
} from "@waku/sdk";
import { contentTopic, WhisperError, type EnvelopeHandler, type HistoryQuery, type Transport, type TransportStatus, type Unsubscribe } from "@1claw/whisper-core";

export interface WakuTransportOptions {
  /** Passed through to `createLightNode`. Defaults to the public Waku network with default bootstrap. */
  node?: CreateNodeOptions;
  /** Multiaddrs to dial directly, e.g. a self-hosted nwaku node. */
  peers?: string[];
  /** How long to wait for LightPush + Filter peers on start. Default 20s. */
  connectTimeoutMs?: number;
  /** Map a Whisper topic name to a Waku content topic. Default: /whisper/1/<name>/proto */
  toContentTopic?: (topic: string) => string;
  /** Use an existing node instead of creating one. The transport will not stop it. */
  existingNode?: LightNode;
}

/**
 * Waku (Logos Messaging) transport: LightPush to send, Filter to receive,
 * Store for offline catch-up. It carries only ciphertext; Whisper encrypts
 * everything before it gets here, and Waku's own encryption is not used.
 */
export class WakuTransport implements Transport {
  readonly name = "waku";
  private node?: LightNode;
  private readonly owned: boolean;
  private readonly topicFn: (t: string) => string;
  private readonly decoders = new Map<string, IDecoder<IDecodedMessage>>();
  private readonly handlers = new Map<string, Set<EnvelopeHandler>>();

  constructor(private readonly opts: WakuTransportOptions = {}) {
    this.topicFn = opts.toContentTopic ?? contentTopic;
    this.node = opts.existingNode;
    this.owned = !opts.existingNode;
  }

  get waku(): LightNode | undefined {
    return this.node;
  }

  async start() {
    if (!this.node) {
      this.node = await createLightNode({ defaultBootstrap: !this.opts.peers?.length, ...this.opts.node });
    }
    if (!this.node.isStarted()) await this.node.start();
    for (const p of this.opts.peers ?? []) await this.node.dial(p).catch(() => undefined);
    await this.node.waitForPeers([Protocols.LightPush, Protocols.Filter], this.opts.connectTimeoutMs ?? 20_000);
  }

  async stop() {
    if (!this.node) return;
    this.node.filter.unsubscribeAll();
    this.decoders.clear();
    this.handlers.clear();
    if (this.owned) await this.node.stop();
  }

  private requireNode(): LightNode {
    if (!this.node) throw new WhisperError("TRANSPORT", "waku transport not started");
    return this.node;
  }

  async publish(topic: string, payload: Uint8Array) {
    const node = this.requireNode();
    const encoder = node.createEncoder({ contentTopic: this.topicFn(topic) });
    const res = await node.lightPush.send(encoder, { payload, timestamp: new Date() }, { autoRetry: true });
    if (!res.successes?.length) {
      const why = res.failures?.map((f) => String(f.error)).join(", ") || "no peers";
      throw new WhisperError("TRANSPORT", `waku lightpush failed: ${why}`);
    }
  }

  async subscribe(topic: string, handler: EnvelopeHandler): Promise<Unsubscribe> {
    const node = this.requireNode();
    let set = this.handlers.get(topic);
    if (!set) {
      set = new Set();
      this.handlers.set(topic, set);
      const decoder = node.createDecoder({ contentTopic: this.topicFn(topic) });
      this.decoders.set(topic, decoder);
      const handlers = set;
      const ok = await node.filter.subscribe(decoder, (msg) => {
        if (!msg.payload?.length) return;
        for (const h of handlers) {
          void Promise.resolve(h({ topic, payload: msg.payload, transportId: msg.hashStr, receivedAt: Date.now() })).catch(() => {});
        }
      });
      if (!ok) {
        this.handlers.delete(topic);
        this.decoders.delete(topic);
        throw new WhisperError("TRANSPORT", `waku filter subscribe failed for ${topic}`);
      }
    }
    set.add(handler);
    return async () => {
      set.delete(handler);
      if (set.size === 0) {
        const d = this.decoders.get(topic);
        this.handlers.delete(topic);
        this.decoders.delete(topic);
        if (d) await node.filter.unsubscribe(d).catch(() => undefined);
      }
    };
  }

  async history(topic: string, q: HistoryQuery, handler: EnvelopeHandler) {
    const node = this.requireNode();
    const decoder = node.createDecoder({ contentTopic: this.topicFn(topic) });
    let n = 0;
    await node.store.queryWithOrderedCallback(
      [decoder],
      async (msg) => {
        if (msg.payload?.length) await handler({ topic, payload: msg.payload, transportId: msg.hashStr, receivedAt: Date.now(), historical: true });
        return q.limit !== undefined && ++n >= q.limit;
      },
      { timeStart: q.since, timeEnd: q.until ?? new Date(), paginationForward: true },
    );
  }

  status(): TransportStatus {
    if (!this.node) return { connected: false, detail: "not started" };
    return { connected: this.node.isConnected(), detail: `health=${this.node.health}` };
  }
}
