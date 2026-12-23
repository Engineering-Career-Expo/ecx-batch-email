export const APP_NAME = "ECX Batch Email API";

export const DEFAULT_PORT = 4000;

export const API_VERSION = "v1";

// Resend Provider Limits
export const RESEND_LIMITS = {
  MAX_BATCH_SIZE: 100, // Resend batch API limit per request
  RATE_LIMIT_PER_SEC: 10,
  /**
   * One POST /emails/batch. Well inside QStash's 60 s HTTP timeout, so the
   * handler still has time to record RETRY before QStash gives up on it.
   */
  BATCH_TIMEOUT_MS: 30_000,
  /** Resend refuses longer Idempotency-Key values. */
  MAX_IDEMPOTENCY_KEY_LENGTH: 256,
  /** Used when a 429 carries no usable Retry-After. */
  DEFAULT_RETRY_AFTER_SECONDS: 1,
  /** Cap on a provider-supplied Retry-After, so one odd header cannot park a chunk for an hour. */
  MAX_RETRY_AFTER_SECONDS: 60,
} as const;

// QStash Flow Control & Queuing Defaults
export const QSTASH_CONFIG = {
  DEFAULT_URL: "https://qstash.upstash.io/v2",
  FLOW_CONTROL: {
    RATE: 2,
    PERIOD: "1s",
    PARALLELISM: 3,
  },
  HTTP_TIMEOUT_SECONDS: 60,
  RETRY_COUNT: 3,
  // QStash retry delay expression (Upstash-Retry-Delay header), in ms:
  // 1s, 2s, 4s, 8s, 16s ... capped at 60s.
  RETRY_DELAY_EXPRESSION: "max(2000, pow(2, retried) * 2000)",
} as const;

// Our own retry/backoff policy for calls to Resend inside the worker
export const RETRY_POLICY = {
  RESEND_MAX_ATTEMPTS: 3,
  RESEND_BACKOFF_MS: [1_000, 3_000, 10_000], // delay before attempt 2, 3, 4
  MAX_BISECT_DEPTH: 8, // safety ceiling for 422 bisection (100 -> 1 needs ~7 splits)
  /**
   * Pause before each bisection sub-batch. Bisection calls Resend from inside
   * one handler, outside QStash flow control, so it paces itself to stay near
   * Resend's account rate limit instead of provoking a burst of 429s.
   */
  BISECT_CALL_SPACING_MS: 500,
  /**
   * How long one send-chunk invocation may run before it must be answering
   * QStash: the HTTP timeout less a margin for the database commit. No Resend
   * call starts unless it can time out (RESEND_LIMITS.BATCH_TIMEOUT_MS) inside
   * this budget.
   */
  SEND_CHUNK_BUDGET_MS: 55_000,
} as const;

// Chunk Lease Durations (PostgreSQL concurrency lock)
export const LEASE_CONFIG = {
  // Must stay longer than QSTASH_CONFIG.HTTP_TIMEOUT_SECONDS, otherwise a lease
  // can expire while the original worker is still running.
  CHUNK_LEASE_DURATION_SECONDS: 120,
  CHUNK_LEASE_TIMEOUT_MS: 120_000,
  CHUNK_RETRY_AFTER_SECONDS: 30, // 503 Retry-After header for concurrent collision
  WATCHDOG_DELAY_SECONDS: 60,
} as const;

// Watchdog recovery thresholds (DISPATCH_FLOW s4 "24-Hour Ambiguity Window", s7).
export const WATCHDOG_CONFIG = {
  /**
   * A QUEUED or RETRY chunk untouched this long has lost its QStash message:
   * QStash's own retries (RETRY_COUNT x HTTP_TIMEOUT_SECONDS plus backoff) are
   * over in under 5 minutes. Kept well above that so a chunk merely waiting in
   * the flow-control backlog is not republished. Republishing too early is
   * still safe (lease + Resend key), only wasteful.
   */
  STALE_CHUNK_SECONDS: 900,
  /**
   * Resend keeps an idempotency key for 24 hours. A chunk still unresolved this
   * long after its first attempt goes to NEEDS_REVIEW instead of being retried.
   * An hour early, the same margin retry-failed uses (RETRY_WINDOW_HOURS), so a
   * redelivery already in flight cannot reach Resend after the key is gone.
   */
  AMBIGUITY_WINDOW_HOURS: 23,
  /**
   * Each watchdog run records a heartbeat {epoch, run, at} in Redis. The
   * hourly sweep treats a SENDING campaign whose last beat is older than this
   * as having lost its chain. A healthy chain beats every ~60-120s (delay +
   * run time), so 5 minutes leaves room for a run QStash is retrying. A false
   * positive is harmless: the sweep re-arms the run the chain would arm next,
   * and QStash collapses the two by dedup ID.
   */
  HEARTBEAT_STALE_SECONDS: 300,
  /** How long a beat is kept: longer than any campaign can stay SENDING (the 23h window plus margin). */
  HEARTBEAT_TTL_SECONDS: 172_800,
  /** The hourly safety-net schedule (DISPATCH_FLOW s7). */
  SWEEP_CRON: "0 * * * *",
  /** Stable QStash schedule ID, so creating the schedule again updates it instead of adding a second. */
  SWEEP_SCHEDULE_ID: "ecx-watchdog-sweep",
} as const;

// ---------------------------------------------------------------------------
// HTTP responses the internal job handlers return TO QStash.
// Source of truth: docs/DISPATCH_FLOW.md section 3 step 10, and PRD v2 section 3.3.
// ---------------------------------------------------------------------------
export const DISPATCH_STATUS_CODES = {
  /** Chunk committed. Stops retries as a success. */
  SUCCESS: 200,

  /**
   * Campaign is PAUSED / PAUSED_ERROR / CANCELLED: mark the chunk HELD or
   * CANCELLED and acknowledge with 200. Returning 200 *consumes* the QStash
   * message, which is what prevents a retry storm across every queued chunk.
   * Resume re-publishes HELD chunks under a new epoch.
   *
   * NOTE: this replaces the former `CAMPAIGN_PAUSED_OR_CANCELLED: 489`, which
   * contradicted DISPATCH_FLOW.md section 3 step 3. A 489 here would have
   * burned the message as a hard failure instead of allowing Resume.
   */
  PAUSED_OR_CANCELLED_ACK: 200,

  /** Another invocation holds the lease. Retryable; send `Retry-After`. */
  CONCURRENT_LEASE_HELD: 503,

  /** Resend 429. Retryable; forward Resend's `Retry-After` when present. */
  RATE_LIMITED: 429,

  /** Network error / Resend 5xx. Retryable with QStash backoff. */
  PROVIDER_UNAVAILABLE: 503,

  /**
   * Permanently non-retryable: Resend 409 idempotency conflict, or a bisection
   * that exhausted its depth or time budget. MUST be sent together with
   * NON_RETRYABLE_HEADER or QStash will keep retrying anyway.
   */
  NON_RETRYABLE: 489,
} as const;

/**
 * Header that makes a 489 actually stop QStash retries.
 * Verified in tests/spikes/phase1-qstash-spike.ts: 489 + this header produced
 * exactly one attempt and fired the failure callback.
 */
export const NON_RETRYABLE_HEADER = "Upstash-NonRetryable-Error";

// ---------------------------------------------------------------------------
// Route mounting. Three classes, three different authentication mechanisms.
// ---------------------------------------------------------------------------
export const API_V1_PREFIX = "/api/v1";
export const INTERNAL_JOBS_PREFIX = "/internal/jobs";

export const ROUTES = {
  HEALTH: "/health",

  /** Mounted under API_V1_PREFIX. Svix-signed, excluded from bearer auth. */
  WEBHOOKS: {
    RESEND: "/webhooks/resend",
  },

  /** Mounted under API_V1_PREFIX. Signed-token only, excluded from bearer auth. */
  UNSUBSCRIBE: "/unsubscribe",

  /** Absolute paths: QStash calls these directly and signs the full URL. */
  INTERNAL_JOBS: {
    SEND_CHUNK: "/internal/jobs/send-chunk",
    CHUNK_FAILED: "/internal/jobs/chunk-failed",
    WATCHDOG: "/internal/jobs/watchdog",
    WATCHDOG_SWEEP: "/internal/jobs/watchdog-sweep",
  },
} as const;
