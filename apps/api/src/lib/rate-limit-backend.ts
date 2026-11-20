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

/**
 * Managed Upstash Redis. Correct across instances, which matters because the
 * API is deployed as serverless functions: an in-process counter would be held
 * per instance, so the effective limit becomes N x the configured value.
 */
function upstashBackend(policy: RateLimitPolicy): RateLimitBackend {
  const limiter = new Ratelimit({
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
      const { success, limit, remaining, reset } = await limiter.limit(key);
      return {
        allowed: success,
        limit,
        remaining,
        resetAt: reset,
        retryAfterSeconds: Math.max(1, Math.ceil((reset - Date.now()) / 1000)),
      };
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
