import { Router } from "express";
import { requireAuth } from "../../middlewares/auth.js";
import {
  dispatchRateLimiter,
  loginRateLimiter,
  testSendRateLimiter,
  uploadRateLimiter,
} from "../../middlewares/rate-limiter.js";
import { createDefaultControlDeps } from "../../../services/campaigns/default-deps.js";
import { createAuthRouter } from "./auth.js";
import { createCampaignsRouter } from "./campaigns.js";
import type { V1RouterOptions } from "./types.js";

export type { V1RouterOptions };

/**
 * The /api/v1 routers. Each mounts its own auth; nothing here applies to the
 * whole prefix. POST /auth/login is the one public route here (rate-limited
 * instead); everything else requires a bearer token.
 */
export function createV1Router(overrides: Partial<V1RouterOptions> = {}): Router {
  const options: V1RouterOptions = {
    requireAuth: overrides.requireAuth ?? requireAuth,
    dispatchLimiter: overrides.dispatchLimiter ?? dispatchRateLimiter,
    testSendLimiter: overrides.testSendLimiter ?? testSendRateLimiter,
    loginLimiter: overrides.loginLimiter ?? loginRateLimiter,
    uploadLimiter: overrides.uploadLimiter ?? uploadRateLimiter,
    deps: overrides.deps ?? createDefaultControlDeps(),
  };

  const router = Router();
  router.use("/auth", createAuthRouter(options));
  router.use("/campaigns", createCampaignsRouter(options));
  return router;
}
