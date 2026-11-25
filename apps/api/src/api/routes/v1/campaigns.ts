import { Router } from "express";
import { asyncHandler } from "../../../lib/async-handler.js";
import {
  cancelCampaign,
  pauseCampaign,
  resumeCampaign,
  retryFailedChunks,
} from "../../../services/campaigns/lifecycle.js";
import { authorize, currentUser } from "../../middlewares/auth.js";
import { campaignTrackResolver } from "../../middlewares/campaign-scope.js";
import { uuidParam } from "../../middlewares/validate.js";
import { createDispatchRouter } from "./dispatch.js";
import type { V1RouterOptions } from "./types.js";

/**
 * /api/v1/campaigns. Bearer auth is mounted on THIS router, not on the
 * /api/v1 prefix: the webhook receiver and the public unsubscribe endpoint
 * share that prefix and must stay unauthenticated (PRD v2 s9.5).
 *
 * Status codes: 202 when the call queued work (resume, retry-failed), 200 for
 * a state change alone (pause, cancel) or an idempotent repeat.
 *
 * Rate limiting: resume and retry-failed publish to QStash, so they share the
 * per-user dispatch budget. Pause and cancel are never throttled: they are
 * how a user stops sending, and must work however often they are pressed.
 */
export function createCampaignsRouter(options: V1RouterOptions): Router {
  const { deps, requireAuth, dispatchLimiter } = options;
  const router = Router();
  const resolveTrack = campaignTrackResolver(deps.db);
  const control = [uuidParam("id"), ...authorize("campaign:control", resolveTrack)];

  router.use(requireAuth);
  router.use("/:id", createDispatchRouter(options));

  router.post(
    "/:id/pause",
    ...control,
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      res.status(200).json(await pauseCampaign(campaignId, currentUser(req), deps, req.log.child({ campaignId })));
    })
  );

  router.post(
    "/:id/resume",
    ...control,
    dispatchLimiter,
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      const { result, accepted } = await resumeCampaign(campaignId, currentUser(req), deps, req.log.child({ campaignId }));
      res.status(accepted ? 202 : 200).json(result);
    })
  );

  router.post(
    "/:id/cancel",
    ...control,
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      res.status(200).json(await cancelCampaign(campaignId, currentUser(req), deps, req.log.child({ campaignId })));
    })
  );

  router.post(
    "/:id/retry-failed",
    ...control,
    dispatchLimiter,
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      res.status(202).json(await retryFailedChunks(campaignId, currentUser(req), deps, req.log.child({ campaignId })));
    })
  );

  return router;
}
