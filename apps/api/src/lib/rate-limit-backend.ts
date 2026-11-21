import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { env } from "../config/env.js";
import { logger } from "./logger.js";

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the caller may retry. At least 1 when blocked. */
  retryAfterSeconds: number;
  /** Unix ms when the window resets, for the X-RateLimit-Reset header. */
  resetAt: number;
}

export interface RateLimitBackend {
  readonly kind: "upstash" | "memory";
  check(key: string): Promise<RateLimitDecision>;
}

export interface RateLimitPolicy {
  /** Namespace, so two limiters never share a bucket. */
  name: string;
  limit: number;
  windowSeconds: number;
}

/** The shape @upstash/ratelimit returns; narrowed so it can be stubbed. */
export interface UpstashLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  /** Unix MILLISECONDS when the window resets. */
  reset: number;
}

export interface UpstashLimiter {
  limit(key: string): Promise<UpstashLimitResult>;
}

/**
 * Converts an Upstash result into our decision.
 *
 * Exported so it can be tested without Redis: this arithmetic is the part that
 * can be wrong, not the network call. `reset` is unix milliseconds, so dividing
 * by the wrong factor or letting a past reset through would produce a
 * Retry-After of 0 or a negative — which a client reads as "retry immediately",
 * turning a rate limit into a hot loop.
 */
export function toDecision(result: UpstashLimitResult, now: number = Date.now()): RateLimitDecision {
  return {
    allowed: result.success,
    limit: result.limit,
    remaining: result.remaining,
    resetAt: result.reset,
    retryAfterSeconds: Math.max(1, Math.ceil((result.reset - now) / 1000)),
  };
}

/**
 * Managed Upstash Redis. Correct across instances, which matters because the
 * API is deployed as serverless functions: an in-process counter would be held
 * per instance, so the effective limit becomes N x the configured value.
 *
 * `limiter` is injectable so the mapping above can be exercised in tests; in
 * production it is left undefined and a real Ratelimit is constructed.
 */
export function upstashBackend(policy: RateLimitPolicy, limiter?: UpstashLimiter): RateLimitBackend {
  const client: UpstashLimiter =
    limiter ??
    new Ratelimit({
      redis: new Redis({
        url: env.UPSTASH_REDIS_REST_URL!,
        token: env.UPSTASH_REDIS_REST_TOKEN!,
      }),
      limiter: Ratelimit.slidingWindow(policy.limit, `${policy.windowSeconds} s`),
      prefix: `ecx:rl:${policy.name}`,
      analytics: false,
    });

  return {
    kind: "upstash",
    async check(key) {
      return toDecision(await client.limit(key));
    },
  };
}

/**
 * In-process fixed window, for local development and tests only.
 *
 * Deliberately NOT used in production: counters live in one instance's memory,
 * so they are wrong the moment there is more than one. env.ts requires the
 * Upstash variables in production for exactly this reason.
 */
export function memoryBackend(policy: RateLimitPolicy): RateLimitBackend {
  const windowMs = policy.windowSeconds * 1000;
  const buckets = new Map<string, { count: number; resetAt: number }>();

  return {
    kind: "memory",
    async check(key) {
      const now = Date.now();
      let bucket = buckets.get(key);

      if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + windowMs };
        buckets.set(key, bucket);
      }

      // Opportunistic sweep: without it the map grows once per distinct key
      // forever, which is a slow leak on a long-lived dev server.
      if (buckets.size > 10_000) {
        for (const [existing, value] of buckets) {
          if (value.resetAt <= now) buckets.delete(existing);
        }
      }

      bucket.count += 1;
      const allowed = bucket.count <= policy.limit;

      return {
        allowed,
        limit: policy.limit,
        remaining: Math.max(0, policy.limit - bucket.count),
        resetAt: bucket.resetAt,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
      };
    },
  };
}

export function createBackend(policy: RateLimitPolicy): RateLimitBackend {
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
    return upstashBackend(policy);
  }

  logger.warn(
    { limiter: policy.name },
    "Upstash Redis not configured; using an in-memory rate limiter. Per-instance only — never correct in production."
  );
  return memoryBackend(policy);
}
