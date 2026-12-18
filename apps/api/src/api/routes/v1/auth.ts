import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { asyncHandler } from "../../../lib/async-handler.js";
import { login, logout } from "../../../services/auth/session.js";
import { currentUser } from "../../middlewares/auth.js";
import { refundRateLimits } from "../../middlewares/rate-limiter.js";
import type { V1RouterOptions } from "./types.js";

/**
 * /api/v1/auth — login, current session, logout.
 *
 *   POST /login    public; rate-limited per email+IP and per email
 *                  (PRD v2 s9.7). Mounted BEFORE body validation, so malformed
 *                  attempts spend the budget too. The per-email bucket counts
 *                  failures only: a successful login refunds it.
 *   GET  /me       bearer; the signed-in user as the server sees them now.
 *   POST /logout   bearer; revokes every session the user holds (204).
 *
 * Responses carrying a token or user data are `no-store`: a bearer token must
 * never land in a shared or browser cache (RFC 6749 s5.1).
 */

const loginBody = z
  .object({
    email: z.string().min(1).max(320),
    // Bounded: argon2 over an unbounded input is free CPU for an attacker.
    password: z.string().min(1).max(1024),
  })
  .strict();

const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};

export function createAuthRouter({ deps, requireAuth, loginLimiter }: V1RouterOptions): Router {
  const router = Router();
  router.use(noStore);

  router.post(
    "/login",
    ...loginLimiter,
    asyncHandler(async (req, res) => {
      const body = loginBody.parse(req.body ?? {});
      const result = await login(deps.db, body, req.log);
      // Only reached when the credentials were good; every failure has thrown.
      // Awaited before responding: serverless hosts may freeze work left
      // running after the response is sent.
      await refundRateLimits(req);
      res.status(200).json(result);
    })
  );

  router.get("/me", requireAuth, (req, res) => {
    res.status(200).json({ user: currentUser(req) });
  });

  router.post(
    "/logout",
    requireAuth,
    asyncHandler(async (req, res) => {
      await logout(deps.db, currentUser(req).id, req.log);
      res.status(204).end();
    })
  );

  return router;
}
