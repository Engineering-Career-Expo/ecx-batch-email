import { Router } from "express";
import { db } from "../../../db/index.js";
import { asyncHandler } from "../../../lib/async-handler.js";
import { processResendEvent, type WebhookDeps } from "../../../services/webhooks/event-ledger.js";
import { svixVerifyMiddleware } from "../../middlewares/svix-verify.js";

/**
 * Resend delivery event ingestion: POST /api/v1/webhooks/resend
 * (ROUTES.WEBHOOKS.RESEND, mounted under the /api/v1/webhooks prefix).
 *
 * Verification is mounted on the ROUTER so an unsigned caller is rejected
 * before route matching, and cannot probe which webhook endpoints exist.
 *
 * Excluded from bearer auth by design (PRD v2 s9.5).
 *
 * Status codes are a contract with Svix, which redelivers on 5xx only:
 *   200  processed, recorded-and-ignored, or a duplicate. Every genuine event
 *        is acknowledged, including ones we cannot use, because redelivering
 *        identical bytes cannot change the outcome.
 *   400  signature missing or invalid (svix-verify.ts).
 *   500  the database failed. Nothing was committed, so the redelivery is
 *        processed from scratch (event-ledger.ts).
 */
export type WebhooksRouterOptions = WebhookDeps;

export function createWebhooksRouter(overrides: Partial<WebhooksRouterOptions> = {}): Router {
  const deps: WebhookDeps = { db: overrides.db ?? db };
  const router = Router();

  router.use(svixVerifyMiddleware);

  router.post(
    "/resend",
    asyncHandler(async (req, res) => {
      // Present and authentic: svixVerifyMiddleware rejects the request otherwise.
      const svixId = req.header("svix-id") as string;
      const outcome = await processResendEvent(deps, { svixId, payload: req.body }, req.log);
      res.status(200).json({ received: true, result: outcome.result });
    })
  );

  return router;
}
