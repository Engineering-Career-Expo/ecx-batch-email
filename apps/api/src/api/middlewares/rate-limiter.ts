import type { Request, RequestHandler } from "express";
import { RateLimitedError } from "../../lib/errors.js";
import {
  type RateLimitBackend,
  type RateLimitPolicy,
  createBackend,
} from "../../lib/rate-limit-backend.js";

export interface RateLimiterOptions extends RateLimitPolicy {
  /** Derives the bucket key. Return null to skip limiting this request. */
  keyBy: (req: Request) => string | null;
  /** Injectable for tests; defaults to Upstash, or memory when unconfigured. */
  backend?: RateLimitBackend;
}

/** Normalises an IP so IPv6 and IPv4-mapped forms share one bucket. */
const clientIp = (req: Request): string => (req.ip ?? "unknown").replace(/^::ffff:/, "");

export function createRateLimiter(options: RateLimiterOptions): RequestHandler {
  const backend = options.backend ?? createBackend(options);

  return (req, res, next) => {
    const key = options.keyBy(req);
    if (key === null) {
      next();
      return;
    }

    backend
      .check(`${options.name}:${key}`)
      .then((decision) => {
        res.setHeader("X-RateLimit-Limit", String(decision.limit));
        res.setHeader("X-RateLimit-Remaining", String(decision.remaining));
        res.setHeader("X-RateLimit-Reset", String(Math.ceil(decision.resetAt / 1000)));

        if (!decision.allowed) {
          req.log.warn({ limiter: options.name, key }, "Rate limit exceeded");
          // RateLimitedError carries Retry-After; publicErrorHandler sends 429.
          throw new RateLimitedError(decision.retryAfterSeconds);
        }

        next();
      })
      .catch(next);
  };
}

/**
 * Login throttling.
 *
 * Keyed on email AND IP, never IP alone: the whole ECX team may sit behind one
 * office NAT, where an IP-only bucket lets one person's failed attempts lock
 * out everybody. Keying on email alone is equally wrong — an attacker would
 * then lock a known account out at will.
 *
 * Generous enough for a human mistyping a password, useless for brute force.
 */
export const loginRateLimiter = createRateLimiter({
  name: "login",
  limit: 10,
  windowSeconds: 600,
  keyBy: (req) => {
    const email = (req.body as { email?: unknown } | undefined)?.email;
    const normalized = typeof email === "string" ? email.trim().toLowerCase() : "unknown";
    return `${normalized}|${clientIp(req)}`;
  },
});

/**
 * Dispatch throttling.
 *
 * One dispatch publishes a QStash message per chunk — hundreds for a large
 * campaign — so an accidental double-click or a retry loop is expensive in a
 * way ordinary reads are not. Keyed per user, since this route is behind auth.
 */
export const dispatchRateLimiter = createRateLimiter({
  name: "dispatch",
  limit: 5,
  windowSeconds: 60,
  keyBy: (req) => req.user?.id ?? clientIp(req),
});
