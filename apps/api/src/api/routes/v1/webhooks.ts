import { Router } from "express";
import { svixVerifyMiddleware } from "../../middlewares/svix-verify.js";

/**
 * Resend delivery event ingestion: POST /api/v1/webhooks/resend.
 *
 * Verification is mounted on the ROUTER so an unsigned caller is rejected
 * before route matching, and cannot probe which webhook endpoints exist.
 *
 * Excluded from bearer auth by design (PRD v2 s9.5).
 */
export const webhooksRouter: Router = Router();

webhooksRouter.use(svixVerifyMiddleware);

// TODO(event ledger): webhooksRouter.post("/resend", asyncHandler(resendEventHandler));
//   Single indexed write to webhook_events, idempotent on svix_id, then
//   forward-only recipient transitions and hard-bounce auto-suppression.
