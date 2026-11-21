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

/** Normalises the submitted address, so one account is always one bucket. */
const loginEmail = (req: Request): string => {
  const email = (req.body as { email?: unknown } | undefined)?.email;
  return typeof email === "string" ? email.trim().toLowerCase() : "unknown";
};

/** Exported so tests pin the real key derivation rather than a copy of it. */
export const loginEmailIpKey = (req: Request): string => `${loginEmail(req)}|${clientIp(req)}`;
export const loginEmailKey = (req: Request): string => loginEmail(req);

export const LOGIN_POLICIES = {
  /**
   * Per address AND IP. Never IP alone: the whole ECX team may sit behind one
   * office NAT, where an IP-only bucket lets one person's failed attempts lock
   * out everybody. Generous enough for a human mistyping a password.
   */
  emailAndIp: { name: "login", limit: 10, windowSeconds: 600 },
  /**
   * Per address, whatever the IP. The bucket above cannot stop a distributed
   * guesser on its own: every fresh IP opens a fresh email+IP bucket, so an
   * attacker rotating addresses gets unlimited attempts against one account.
   * This caps total guesses per account per hour however many hosts they come
   * from.
   *
   * The cost of having it is that ~30 wrong guesses an hour against a known
   * address also keep the real owner out for the remainder of that hour. It is
   * set loose, and mounted second, to keep that window small: a single-IP
   * flood is stopped by the tighter bucket without ever touching this one.
   * Follow-up once routes/v1/auth.ts exists — consume this bucket only on a
   * FAILED attempt, so a correct password is never throttled by it.
   */
  email: { name: "login-email", limit: 30, windowSeconds: 3600 },
} as const;

export const loginEmailIpRateLimiter = createRateLimiter({
  ...LOGIN_POLICIES.emailAndIp,
  keyBy: loginEmailIpKey,
});

export const loginEmailRateLimiter = createRateLimiter({
  ...LOGIN_POLICIES.email,
  keyBy: loginEmailKey,
});

/**
 * Login throttling. Mount BOTH buckets, in this order:
 *
 *   router.post("/login", ...loginRateLimiter, asyncHandler(login))
 *
 * Order matters. The tighter email+IP bucket runs first so an ordinary
 * single-source flood is rejected there and never spends the account-wide
 * budget. Both set X-RateLimit-*, so a request that passes the first reports
 * the account bucket's remaining budget — the one that is about to bite.
 */
export const loginRateLimiter: RequestHandler[] = [loginEmailIpRateLimiter, loginEmailRateLimiter];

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
