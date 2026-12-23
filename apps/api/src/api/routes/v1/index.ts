import { Router } from "express";
import { ROUTES } from "../../../config/constants.js";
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
import { createSuppressionRouter } from "./suppression.js";
import { createTemplatesRouter } from "./templates.js";
import { createTracksRouter } from "./tracks.js";
import { createUnsubscribeRouter } from "./unsubscribe.js";
import type { V1RouterOptions } from "./types.js";

export type { V1RouterOptions };

/**
 * The /api/v1 routers. Each mounts its own auth; nothing here applies to the
 * whole prefix. Two routes are public: POST /auth/login (rate-limited
 * instead) and the unsubscribe router (PRD v2 s9.5), whose signed token is
 * the credential. Everything else requires a bearer token.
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
  router.use(ROUTES.UNSUBSCRIBE, createUnsubscribeRouter({ db: options.deps.db }));
  router.use("/campaigns", createCampaignsRouter(options));
  router.use("/suppression", createSuppressionRouter(options));
  router.use("/templates", createTemplatesRouter(options));
  router.use("/tracks", createTracksRouter(options));
  return router;
}
