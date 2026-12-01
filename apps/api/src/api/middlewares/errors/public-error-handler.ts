import type { ErrorRequestHandler } from "express";
import {
  MalformedBodyError,
  PayloadTooLargeError,
  PublicError,
  ValidationError,
  isJobError,
  isPublicError,
} from "../../../lib/errors.js";
import { asBodyParserFailure, asZodError, describeUnknown, sendError } from "./shared.js";

/**
 * Error handler for the public control plane. Mount on the /api/v1 router,
 * after its routes.
 *
 * It speaks ordinary HTTP only. It deliberately does NOT understand JobError:
 * those encode the QStash redelivery contract, and 489 is an Upstash
 * convention that is meaningless to a browser. One arriving here is a bug —
 * a job-only error thrown on a public route — so it is logged as an internal
 * failure rather than translated into something a client might act on.
 */
export const publicErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (isPublicError(err)) {
    sendError(req, res, err);
    return;
  }

  const zodError = asZodError(err);
  if (zodError) {
    sendError(req, res, new ValidationError("Request validation failed", zodError.flatten()));
    return;
  }

  const bodyFailure = asBodyParserFailure(err);
  if (bodyFailure) {
    sendError(
      req,
      res,
      bodyFailure.kind === "too-large"
        ? new PayloadTooLargeError(bodyFailure.message)
        : new MalformedBodyError(bodyFailure.message)
    );
    return;
  }

  if (isJobError(err)) {
    req.log.error(
      { err, code: err.code, path: req.path },
      "Job-only error thrown on a public route: this is a routing or coding bug"
    );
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
