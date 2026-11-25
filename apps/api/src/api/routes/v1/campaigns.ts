import { Router } from "express";
import { createDispatchRouter } from "./dispatch.js";
import type { V1RouterOptions } from "./types.js";

/**
 * /api/v1/campaigns. Bearer auth is mounted on THIS router, not on the
 * /api/v1 prefix: the webhook receiver and the public unsubscribe endpoint
 * share that prefix and must stay unauthenticated (PRD v2 s9.5).
 */
export function createCampaignsRouter(options: V1RouterOptions): Router {
  const router = Router();
  router.use(options.requireAuth);
  router.use("/:id", createDispatchRouter(options));
  return router;
}
