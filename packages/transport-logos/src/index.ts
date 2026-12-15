import {
  createLightNode,
  Protocols,
  type CreateNodeOptions,
  type IDecodedMessage,
  type IDecoder,
  type LightNode,
} from "@waku/sdk";
import { contentTopic, WhisperError, type EnvelopeHandler, type HistoryQuery, type Transport, type TransportStatus, type Unsubscribe } from "@1claw/whisper-core";

/**
 * Known-good network presets. The SDK's built-in default bootstrap list
 * (status.im "sandbox"/"test" fleets) has been decommissioned, so we dial
 * live fleet nodes directly.
 */
export const LOGOS_PRESETS = {
  /** Status production fleet: cluster 16, static sharding. Public infrastructure run by Status/Logos. */
  "status-prod": {
    clusterId: 16,
    shardId: 64,
    peers: ["boot-01.do-ams3", "boot-01.gc-us-central1-a", "boot-01.ac-cn-hongkong-c"].map(
      (h) => `/dns4/${h}.status.prod.status.im/tcp/443/wss`,
    ),
  },
} as const;
export type LogosPreset = keyof typeof LOGOS_PRESETS;

export interface LogosTransportOptions {
  /** Network preset. Default "status-prod". Explicit clusterId/shardId/peers override it. */
  preset?: LogosPreset | "none";
  clusterId?: number;
  /** Static shard to publish and subscribe on. */
  shardId?: number;
  /** Passed through to `createLightNode`. Defaults to the public Logos network with default bootstrap. */
  node?: CreateNodeOptions;
  /** Multiaddrs to dial directly, e.g. a self-hosted nwaku node. Replaces the preset's peers. */
  peers?: string[];
  /** How long to wait for LightPush + Filter peers on start. Default 20s. */
  connectTimeoutMs?: number;
  /** Map a Whisper topic name to a Logos content topic. Default: /whisper/1/<name>/proto */
  toContentTopic?: (topic: string) => string;
  /** Use an existing node instead of creating one. The transport will not stop it. */
  existingNode?: LightNode;
}

/**
 * Logos Messaging transport: LightPush to send, Filter to receive,
 * Store for offline catch-up. It carries only ciphertext; Whisper encrypts
 * everything before it gets here, and Logos's own encryption is not used.
 */
export class LogosTransport implements Transport {
  readonly name = "logos";
  private node?: LightNode;
  private readonly owned: boolean;
  private readonly topicFn: (t: string) => string;
  private readonly decoders = new Map<string, IDecoder<IDecodedMessage>>();
  private readonly handlers = new Map<string, Set<EnvelopeHandler>>();
  private readonly shardId?: number;
  private readonly clusterId?: number;
  private readonly peers: string[];

  constructor(private readonly opts: LogosTransportOptions = {}) {
    const preset = opts.preset === "none" ? undefined : LOGOS_PRESETS[opts.preset ?? "status-prod"];
    this.clusterId = opts.clusterId ?? preset?.clusterId;
    this.shardId = opts.shardId ?? preset?.shardId;
    this.peers = opts.peers?.length ? opts.peers : [...(preset?.peers ?? [])];
    this.topicFn = opts.toContentTopic ?? contentTopic;
    this.node = opts.existingNode;
    this.owned = !opts.existingNode;
  }

  get lightNode(): LightNode | undefined {
    return this.node;
  }

  async start() {
    if (!this.node) {
      // The SDK dials only secure websockets (wss) by default. A peer given as plain ws, such as a
      // local node, needs that filter off, or it is skipped without an error.
      const plainWs = this.peers.some((p) => /\/ws(\/|$)/.test(p));
      this.node = await createLightNode({
        defaultBootstrap: !this.peers.length,
        ...(this.clusterId !== undefined ? { networkConfig: { clusterId: this.clusterId } } : {}),
        // hideWebSocketInfo: no "expected WebSocket failures" banner on the console.
        libp2p: { hideWebSocketInfo: true, ...(plainWs ? { filterMultiaddrs: false } : {}) },
        ...this.opts.node,
      });
    }
    if (!this.node.isStarted()) await this.node.start();
    await Promise.all(this.peers.map((p) => this.node!.dial(p).catch(() => undefined)));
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
    if (!this.node) throw new WhisperError("TRANSPORT", "logos transport not started");
    return this.node;
  }

  async publish(topic: string, payload: Uint8Array) {
    const node = this.requireNode();
    const encoder = node.createEncoder({ contentTopic: this.topicFn(topic), shardId: this.shardId });
    const res = await node.lightPush.send(encoder, { payload, timestamp: new Date() }, { autoRetry: true });
    if (!res.successes?.length) {
      const why = res.failures?.map((f) => String(f.error)).join(", ") || "no peers";
      throw new WhisperError("TRANSPORT", `logos lightpush failed: ${why}`);
    }
  }

  async subscribe(topic: string, handler: EnvelopeHandler): Promise<Unsubscribe> {
    const node = this.requireNode();
    let set = this.handlers.get(topic);
    if (!set) {
      set = new Set();
      this.handlers.set(topic, set);
      const decoder = node.createDecoder({ contentTopic: this.topicFn(topic), shardId: this.shardId });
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
        throw new WhisperError("TRANSPORT", `logos filter subscribe failed for ${topic}`);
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
    const decoder = node.createDecoder({ contentTopic: this.topicFn(topic), shardId: this.shardId });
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
    return { connected: String(this.node.health) !== "Unhealthy", detail: `health=${this.node.health} cluster=${this.clusterId ?? "default"} shard=${this.shardId ?? "auto"}` };
  }
}

/**
 * Builds a transport from WHISPER_LOGOS_PRESET ("status-prod" | "none"),
 * WHISPER_LOGOS_PEERS (comma multiaddrs), WHISPER_LOGOS_CLUSTER and WHISPER_LOGOS_SHARD.
 * The older WHISPER_WAKU_* names still work.
 */
export function logosFromEnv(env: Record<string, string | undefined> = process.env, extra: LogosTransportOptions = {}): LogosTransport {
  const num = (v?: string) => (v === undefined || v === "" ? undefined : Number(v));
  const get = (k: string) => env[`WHISPER_LOGOS_${k}`] ?? env[`WHISPER_WAKU_${k}`];
  return new LogosTransport({
    preset: (get("PRESET") as LogosPreset | "none" | undefined) ?? "status-prod",
    peers: get("PEERS")?.split(",").map((s) => s.trim()).filter(Boolean),
    clusterId: num(get("CLUSTER")),
    shardId: num(get("SHARD")),
    connectTimeoutMs: 60_000,
    ...extra,
  });
}
