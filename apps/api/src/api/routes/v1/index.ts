import { Router } from "express";
import { ROUTES } from "../../../config/constants.js";
import { requireAuth } from "../../middlewares/auth.js";
import { dispatchRateLimiter, testSendRateLimiter } from "../../middlewares/rate-limiter.js";
import { createDefaultControlDeps } from "../../../services/campaigns/default-deps.js";
import { createCampaignsRouter } from "./campaigns.js";
import { createSuppressionRouter } from "./suppression.js";
import { createUnsubscribeRouter } from "./unsubscribe.js";
import type { V1RouterOptions } from "./types.js";

export type { V1RouterOptions };

/**
 * The /api/v1 routers. Each mounts its own auth; nothing here applies to the
 * whole prefix. Unsubscribe is the one router WITHOUT bearer auth (PRD v2
 * s9.5): its signed token is the credential.
 */
export function createV1Router(overrides: Partial<V1RouterOptions> = {}): Router {
  const options: V1RouterOptions = {
    requireAuth: overrides.requireAuth ?? requireAuth,
    dispatchLimiter: overrides.dispatchLimiter ?? dispatchRateLimiter,
    testSendLimiter: overrides.testSendLimiter ?? testSendRateLimiter,
    deps: overrides.deps ?? createDefaultControlDeps(),
  };

  const router = Router();
  router.use(ROUTES.UNSUBSCRIBE, createUnsubscribeRouter({ db: options.deps.db }));
  router.use("/campaigns", createCampaignsRouter(options));
  router.use("/suppression", createSuppressionRouter(options));
  return router;
}
