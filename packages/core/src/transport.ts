/**
 * A transport moves opaque, already-encrypted bytes between agents on named
 * topics. It never sees plaintext or keys, so any pub/sub network can be
 * one: Logos today; libp2p gossipsub, Nostr relays or a local socket bus
 * later. Agents can run several transports at once for redundancy.
 */
export interface InboundEnvelope {
  topic: string;
  payload: Uint8Array;
  /** Transport-native id (such as a Logos message hash), used to drop duplicates. */
  transportId?: string;
  receivedAt: number;
  /** Set when the envelope came from a history or store query rather than live delivery. */
  historical?: boolean;
}

export type EnvelopeHandler = (env: InboundEnvelope) => void | Promise<void>;
export type Unsubscribe = () => Promise<void>;

export interface HistoryQuery {
  since?: Date;
  until?: Date;
  limit?: number;
}

export interface Transport {
  /** Unique short name, e.g. "logos" or "memory". */
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  publish(topic: string, payload: Uint8Array): Promise<void>;
  subscribe(topic: string, handler: EnvelopeHandler): Promise<Unsubscribe>;
  /** Optional: fetch messages published while this agent was offline. */
  history?(topic: string, query: HistoryQuery, handler: EnvelopeHandler): Promise<void>;
  /** Optional health signal for status endpoints. */
  status?(): TransportStatus;
}

export interface TransportStatus {
  connected: boolean;
  peers?: number;
  detail?: string;
}
