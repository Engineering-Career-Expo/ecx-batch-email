export const APP_NAME = "ECX Batch Email API";

export const DEFAULT_PORT = 4000;

export const API_VERSION = "v1";

// Resend Provider Limits
export const RESEND_LIMITS = {
  MAX_BATCH_SIZE: 100, // Resend batch API limit per request
  RATE_LIMIT_PER_SEC: 10,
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
  RETRY_COUNT: 5,
  // QStash retry delay expression (Upstash-Retry-Delay header), in ms:
  // 1s, 2s, 4s, 8s, 16s ... capped at 60s.
  RETRY_DELAY_EXPRESSION: "min(60000, pow(2, retried) * 1000)",
} as const;

// Our own retry/backoff policy for calls to Resend inside the worker
export const RETRY_POLICY = {
  RESEND_MAX_ATTEMPTS: 3,
  RESEND_BACKOFF_MS: [1_000, 3_000, 10_000], // delay before attempt 2, 3, 4
  MAX_BISECT_DEPTH: 8, // safety ceiling for 422 bisection (100 -> 1 needs ~7 splits)
} as const;

// Chunk Lease Durations (PostgreSQL concurrency lock)
export const LEASE_CONFIG = {
  // Must stay longer than QSTASH_CONFIG.HTTP_TIMEOUT_SECONDS, otherwise a lease
  // can expire while the original worker is still running.
  CHUNK_LEASE_DURATION_SECONDS: 120,
  CHUNK_LEASE_TIMEOUT_MS: 120_000,
  CHUNK_RETRY_AFTER_SECONDS: 30, // 503 Retry-After header for concurrent collision
  WATCHDOG_DELAY_MINUTES: 5,
} as const;

// HTTP Status Codes specific to ECX Dispatch Pipeline
export const DISPATCH_STATUS_CODES = {
  SUCCESS: 200,
  CAMPAIGN_PAUSED_OR_CANCELLED: 489,
  CONCURRENT_LEASE_HELD: 503,
  RATE_LIMITED: 429,
} as const;

export const ROUTES = {
  HEALTH: "/health",
  WEBHOOKS: {
    RESEND: "/webhooks/resend",
  },
  INTERNAL_JOBS: {
    SEND_CHUNK: "/internal/jobs/send-chunk",
    CHUNK_FAILED: "/internal/jobs/chunk-failed",
    WATCHDOG: "/internal/jobs/watchdog",
  },
} as const;
