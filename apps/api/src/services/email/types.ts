import type { ResendBatchEmailItem } from "../templates/types.js";

export type { ResendBatchEmailItem };

/**
 * Every way one POST /emails/batch can end, already sorted into what the
 * send-chunk handler does next (DISPATCH_FLOW s3 step 10). The status codes
 * are what the handler returns to QStash, not what Resend returned:
 *
 *   sent           -> commit, 200
 *   rate-limited   -> chunk RETRY, 429 + Retry-After
 *   unavailable    -> chunk RETRY, 503
 *   rejected       -> bisect (s5)
 *   unauthorized   -> chunk HELD, campaign PAUSED_ERROR, 200
 *   needs-review   -> chunk NEEDS_REVIEW, 489 + non-retryable header
 */
export type BatchSendResult =
  /** Accepted. messageIds[i] belongs to emails[i]. */
  | { kind: "sent"; messageIds: string[] }
  /** 429. retryAfterSeconds is already parsed and clamped. */
  | { kind: "rate-limited"; retryAfterSeconds: number }
  /**
   * 5xx, timeout, network failure, a same-key request still in flight, or a
   * status Resend does not document here. Safe to retry with the same key.
   * `status` is null when Resend never answered.
   */
  | { kind: "unavailable"; status: number | null; message: string }
  /** 400 / 413 / 422: Resend refused the whole batch. Splitting it can help. */
  | { kind: "rejected"; status: number; message: string }
  /** 401 / 403: bad API key or unverified sending domain. Systemic. */
  | { kind: "unauthorized"; status: number; message: string }
  /**
   * A retry cannot resolve this and an operator must look: the key was reused
   * with a different payload (409), or Resend accepted the batch but its
   * message IDs do not line up with the input.
   */
  | { kind: "needs-review"; status: number; message: string };

export interface BatchEmailSender {
  /**
   * Sends up to 100 emails in one request. Never rejects for a provider or
   * network failure: every such outcome is a BatchSendResult. Throws only for
   * caller errors (empty or oversized batch, invalid idempotency key).
   */
  sendBatch(
    emails: readonly ResendBatchEmailItem[],
    idempotencyKey: string,
  ): Promise<BatchSendResult>;
}
