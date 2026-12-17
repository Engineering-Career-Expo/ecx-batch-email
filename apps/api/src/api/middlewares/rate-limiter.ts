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
  /**
   * What to do when the BACKEND fails — an Upstash outage or a network error —
   * which is not the same as the caller being over the limit. Default false:
   * the error surfaces and the route fails closed. True logs at error and lets
   * the request through, for routes where losing the limiter is cheaper than
   * losing the route.
   */
  failOpen?: boolean;
  /**
   * Count only unsuccessful requests. The unit is still consumed up front, so
   * concurrent requests cannot overshoot the limit, but the route hands it back
   * by calling `refundRateLimits(req)` once it knows the request succeeded.
   * Without that call the request stays counted, so anything that is not an
   * explicit success (a 4xx, a 5xx, a dropped connection) spends the budget.
   */
  refundOnSuccess?: boolean;
}

type Refund = () => Promise<void>;

/**
 * Refunds registered by `refundOnSuccess` limiters on the current request.
 * A WeakMap rather than a field on Request, so an entry cannot outlive its
 * request and nothing outside this module can read or forge one.
 */
const pendingRefunds = new WeakMap<Request, Refund[]>();

/**
 * Hands back the units that `refundOnSuccess` limiters took for this request.
 * Call it on the success path, BEFORE sending the response: on serverless
 * hosts, work left running after the response is sent may never finish.
 *
 * Never throws. A refund that fails is logged, and the request stays counted:
 * failing an otherwise successful request over bookkeeping would be worse.
 * Safe to call more than once, and on requests with nothing to refund.
 */
export async function refundRateLimits(req: Request): Promise<void> {
  const refunds = pendingRefunds.get(req);
  if (!refunds) return;
  pendingRefunds.delete(req);
  await Promise.all(refunds.map((refund) => refund()));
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

    const bucket = `${options.name}:${key}`;

    backend
      .check(bucket)
      .catch((err: unknown) => {
        // Backend down, not caller over limit. Failing closed here would turn an
        // Upstash outage into a 500 on the route.
        if (!options.failOpen) throw err;
        req.log.error(
          { err, limiter: options.name },
          "Rate limiter backend failed; allowing the request through (failOpen)"
        );
        return null;
      })
      .then((decision) => {
        // Failed open above: no decision, no headers, no limiting.
        if (decision === null) {
          next();
          return;
        }

        res.setHeader("X-RateLimit-Limit", String(decision.limit));
        res.setHeader("X-RateLimit-Remaining", String(decision.remaining));
        res.setHeader("X-RateLimit-Reset", String(Math.ceil(decision.resetAt / 1000)));

        if (!decision.allowed) {
          req.log.warn({ limiter: options.name, key }, "Rate limit exceeded");
          // RateLimitedError carries Retry-After; publicErrorHandler sends 429.
          throw new RateLimitedError(decision.retryAfterSeconds);
        }

        // Registered only once a unit was actually taken: a request that was
        // blocked, skipped (null key) or let through by failOpen consumed
        // nothing, so it has nothing to give back.
        if (options.refundOnSuccess) {
          const refunds = pendingRefunds.get(req) ?? [];
          refunds.push(async () => {
            try {
              const after = await backend.refund(bucket);
              // These headers come from the last limiter in the chain, so
              // after a refund they report the restored budget.
              res.setHeader("X-RateLimit-Remaining", String(after.remaining));
            } catch (err: unknown) {
              req.log.error({ err, limiter: options.name }, "Rate limit refund failed; request stays counted");
            }
          });
          pendingRefunds.set(req, refunds);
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
   * It counts FAILED attempts only (refundOnSuccess): POST /auth/login refunds
   * the unit once the credentials check out, so the owner signing in, however
   * often and from however many devices, never spends it.
   *
   * What it cannot avoid: once ~30 wrong guesses in an hour have filled it, the
   * owner is refused too until the window slides, because the bucket must
   * answer before the password is checked. Checking first and letting a
   * correct password through a full bucket would tell a guesser exactly when
   * they had it right, which would make the cap useless. It is set loose, and
   * mounted second, to keep that window small: a single-IP flood is stopped by
   * the tighter bucket without ever touching this one.
   */
  email: { name: "login-email", limit: 30, windowSeconds: 3600, refundOnSuccess: true },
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
 * Login throttling. Mount BOTH buckets, in this order, and call
 * refundRateLimits(req) on success before responding:
 *
 *   router.post("/login", ...loginRateLimiter, asyncHandler(async (req, res) => {
 *     const result = await login(...);   // throws on bad credentials
 *     await refundRateLimits(req);       // success: the account bucket gets its unit back
 *     res.json(result);
 *   }))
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
 *
 * failOpen: a Redis outage must not block a broadcast. The real guard against
 * a double dispatch is the DRAFT-state precondition in the route, not this
 * counter, so letting requests through while the backend is down costs little.
 * The login buckets deliberately do NOT set it: they exist to stop brute force,
 * and failing open would quietly remove that during an outage, so a loud 500 on
 * login is the better failure.
 */
export const DISPATCH_POLICY = {
  name: "dispatch",
  limit: 5,
  windowSeconds: 60,
  failOpen: true,
} as const;

export const dispatchRateLimiter = createRateLimiter({
  ...DISPATCH_POLICY,
  keyBy: (req) => req.user?.id ?? clientIp(req),
});

/**
 * Test-send throttling. Each call sends one real email to the caller's own
 * inbox, so a stuck button or script would otherwise spend provider quota and
 * flood that inbox. Generous for a human iterating on a template.
 *
 * failOpen for the same reason as dispatch: losing the limiter during a Redis
 * outage costs at most a few extra test emails, while failing closed would
 * block the pre-flight step that dispatch requires.
 */
export const TEST_SEND_POLICY = {
  name: "test-send",
  limit: 10,
  windowSeconds: 60,
  failOpen: true,
} as const;

export const testSendRateLimiter = createRateLimiter({
  ...TEST_SEND_POLICY,
  keyBy: (req) => req.user?.id ?? clientIp(req),
});

/**
 * Recipient-upload throttling. Each call buffers up to 4 MB and parses it
 * (XLSX parsing is CPU-heavy), so a looping client or script would tie up the
 * function. Generous for a human fixing and re-uploading a sheet.
 *
 * failOpen for the same reason as test-send: a Redis outage must not block
 * the ingestion step every campaign needs.
 */
export const UPLOAD_POLICY = {
  name: "upload",
  limit: 10,
  windowSeconds: 60,
  failOpen: true,
} as const;

export const uploadRateLimiter = createRateLimiter({
  ...UPLOAD_POLICY,
  keyBy: (req) => req.user?.id ?? clientIp(req),
});
