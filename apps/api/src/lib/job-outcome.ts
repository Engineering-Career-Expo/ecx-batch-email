/**
 * The result of an internal job invocation.
 *
 * These are NOT errors. DISPATCH_FLOW.md section 3 specifies a ten-step
 * decision table whose branches — paused campaign, held lease, rate limit —
 * are ordinary expected outcomes. Modelling them as exceptions would use
 * exceptional control flow for the normal path, and would leave the two
 * outcomes that return 200 with nowhere to live.
 *
 * A handler returns one of these; the adapter in api/routes/internal/job-route.ts
 * turns it into the HTTP response QStash interprets. Genuine surprises are
 * still thrown and become a retryable 500.
 */
export type JobOutcome =
  /** Work committed. The chunk is terminal; QStash must not redeliver. */
  | { kind: "committed"; detail?: Record<string, unknown> }
  /**
   * Campaign is PAUSED / PAUSED_ERROR / CANCELLED, so the chunk was marked HELD
   * or CANCELLED. Answered with 200 to CONSUME the message: a non-2xx would
   * make QStash retry every queued chunk of a paused campaign in a storm.
   * Resume re-publishes HELD chunks under a new epoch.
   */
  | { kind: "campaign-halted"; chunkStatus: "HELD" | "CANCELLED"; reason: string }
  /** Another invocation holds the lease. Retry: it will find the chunk SENT. */
  | { kind: "lease-held"; retryAfterSeconds: number }
  /** Resend 429. Retry, honouring the provider's Retry-After when it gave one. */
  | { kind: "rate-limited"; retryAfterSeconds: number }
  /** Network error or Resend 5xx. Retry with QStash's backoff. */
  | { kind: "provider-unavailable"; providerStatus?: number; reason?: string }
  /**
   * A retry provably cannot help: Resend 409 idempotency conflict, or a
   * bisection that exhausted its budget. Stops redelivery permanently and
   * fires the failure callback.
   */
  | { kind: "non-retryable"; reason: string; details?: unknown };

export type JobOutcomeKind = JobOutcome["kind"];

// Convenience constructors, so handlers read as a decision table.
export const committed = (detail?: Record<string, unknown>): JobOutcome => ({ kind: "committed", detail });

export const campaignHalted = (chunkStatus: "HELD" | "CANCELLED", reason: string): JobOutcome => ({
  kind: "campaign-halted",
  chunkStatus,
  reason,
});

export const leaseHeld = (retryAfterSeconds: number): JobOutcome => ({ kind: "lease-held", retryAfterSeconds });

export const rateLimited = (retryAfterSeconds: number): JobOutcome => ({ kind: "rate-limited", retryAfterSeconds });

export const providerUnavailable = (providerStatus?: number, reason?: string): JobOutcome => ({
  kind: "provider-unavailable",
  providerStatus,
  reason,
});

export const nonRetryable = (reason: string, details?: unknown): JobOutcome => ({
  kind: "non-retryable",
  reason,
  details,
});
