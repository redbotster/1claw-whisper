export type WhisperErrorCode =
  | "DECRYPT_FAILED"
  | "BAD_SIGNATURE"
  | "BAD_CARD"
  | "KEY_MISMATCH"
  | "UNKNOWN_CONTACT"
  | "UNKNOWN_GROUP"
  | "NOT_A_MEMBER"
  | "NOT_AN_ADMIN"
  | "REPLAY"
  | "MALFORMED"
  | "TOO_LARGE"
  | "TRANSPORT"
  | "TIMEOUT";

export class WhisperError extends Error {
  constructor(
    readonly code: WhisperErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WhisperError";
  }
}
