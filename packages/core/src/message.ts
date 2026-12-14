/** Where a message is addressed. Group messages carry the key epoch they were sealed under. */
export type Recipient = { kind: "dm"; id: string } | { kind: "group"; id: string; epoch: number };

/**
 * The plaintext message, visible only to the sender and recipients.
 * `type` is an open, namespaced string: built-in types live in the SDK's
 * protocol module and vendors add their own (e.g. "x-acme.deploy").
 */
export interface WhisperMessage<B = unknown> {
  v: 1;
  id: string;
  ts: number;
  from: string;
  to: Recipient;
  type: string;
  body: B;
  thread?: string;
  replyTo?: string;
  /** Sender asks for a delivery receipt. */
  ack?: boolean;
  /** Recipients should drop the message after this time (ms since epoch). */
  expiresAt?: number;
}

export const MESSAGE_TYPE_RE = /^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)*$/;
