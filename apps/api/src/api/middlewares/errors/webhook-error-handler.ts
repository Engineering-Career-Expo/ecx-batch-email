import type { ErrorRequestHandler } from "express";
import { MalformedBodyError, PublicError, isPublicError } from "../../../lib/errors.js";
import { asBodyParserFailure, describeUnknown, sendError } from "./shared.js";

/**
 * Error handler for /api/v1/webhooks/*, where the caller is Resend via Svix.
 * Mount on the webhooks router, after its routes.
 *
 * Svix redelivers on 5xx and treats 4xx as "do not redeliver", which is the
 * same convention Stripe and GitHub use. So a malformed or unverifiable
 * payload must be 4xx: those bytes will never become valid. A genuine
 * server-side fault must stay 5xx so the event is redelivered rather than
 * silently lost — a dropped bounce event means a suppression never recorded.
 */
export const webhookErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (isPublicError(err)) {
    sendError(req, res, err);
    return;
  }

  const bodyFailure = asBodyParserFailure(err);
  if (bodyFailure) {
    sendError(req, res, new MalformedBodyError(bodyFailure.message));
    return;
  }

  sendError(
    req,
    res,
    new PublicError({
      status: 500,
      code: "INTERNAL_ERROR",
      message: describeUnknown(err),
      cause: err,
      expected: false,
    })
  );
};
