import { Router } from "express";
import { requireAuth } from "../../middlewares/auth.js";
import { dispatchRateLimiter, testSendRateLimiter } from "../../middlewares/rate-limiter.js";
import { createDefaultControlDeps } from "../../../services/campaigns/default-deps.js";
import { createCampaignsRouter } from "./campaigns.js";
import type { V1RouterOptions } from "./types.js";

export type { V1RouterOptions };

/**
 * The bearer-protected /api/v1 routers. Each mounts its own auth; nothing here
 * applies to the whole prefix.
 */
export function createV1Router(overrides: Partial<V1RouterOptions> = {}): Router {
  const options: V1RouterOptions = {
    requireAuth: overrides.requireAuth ?? requireAuth,
    dispatchLimiter: overrides.dispatchLimiter ?? dispatchRateLimiter,
    testSendLimiter: overrides.testSendLimiter ?? testSendRateLimiter,
    deps: overrides.deps ?? createDefaultControlDeps(),
  };

  const router = Router();
  router.use("/campaigns", createCampaignsRouter(options));
  return router;
}
