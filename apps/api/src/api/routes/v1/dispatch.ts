import { Router } from "express";
import { asyncHandler } from "../../../lib/async-handler.js";
import { dispatchCampaign } from "../../../services/campaigns/dispatch.js";
import { previewDispatch } from "../../../services/campaigns/dispatch-preview.js";
import { sendTestEmail } from "../../../services/campaigns/test-send.js";
import { authorize, currentUser } from "../../middlewares/auth.js";
import { campaignTrackResolver } from "../../middlewares/campaign-scope.js";
import { uuidParam } from "../../middlewares/validate.js";
import type { V1RouterOptions } from "./types.js";

/**
 * Mounted at /campaigns/:id (mergeParams), behind requireAuth.
 *
 * Middleware order is load-bearing:
 *   uuidParam   a malformed id is a 400 before any query sees it
 *   authorize   role, then track scope via one campaign lookup
 *   limiter     keyed per user, so it runs after auth and only for permitted callers
 *
 * GET /dispatch-preview is a read with no limiter, behind the same
 * campaign:dispatch permission: only someone who could dispatch needs to know
 * whether a dispatch would succeed.
 */
export function createDispatchRouter({ deps, dispatchLimiter, testSendLimiter }: V1RouterOptions): Router {
  const router = Router({ mergeParams: true });
  const resolveTrack = campaignTrackResolver(deps.db);

  router.post(
    "/dispatch",
    uuidParam("id"),
    ...authorize("campaign:dispatch", resolveTrack),
    dispatchLimiter,
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      const result = await dispatchCampaign(campaignId, currentUser(req), deps, req.log.child({ campaignId }));
      res.status(202).json(result);
    })
  );

  router.post(
    "/test-send",
    uuidParam("id"),
    ...authorize("campaign:test-send", resolveTrack),
    testSendLimiter,
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      const log = req.log.child({ campaignId });
      const result = await sendTestEmail(campaignId, currentUser(req), req.requestId, deps, log);
      res.status(200).json(result);
    })
  );

  router.get(
    "/dispatch-preview",
    uuidParam("id"),
    ...authorize("campaign:dispatch", resolveTrack),
    asyncHandler(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json(await previewDispatch(req.params.id!, deps));
    })
  );

  return router;
}
