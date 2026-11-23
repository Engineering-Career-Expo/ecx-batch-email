import type { ErrorRequestHandler, RequestHandler } from "express";
import { NotFoundError, PublicError, isAppError } from "../../../lib/errors.js";
import { asBodyParserFailure, describeUnknown, sendError } from "./shared.js";

/** Terminal 404. Mount after all routers, before fallbackErrorHandler. */
export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new NotFoundError(`No route for ${req.method} ${req.path}`));
};

/**
 * Last-resort handler for paths outside the three route classes (/health, and
 * anything unmatched). Registered last, at the app root.
 *
 * Each route class mounts its own handler, so reaching this one means either an
 * unrouted path or a class whose handler already declined — both ordinary.
 */
export const fallbackErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (isAppError(err)) {
    sendError(req, res, err);
    return;
  }

  const bodyFailure = asBodyParserFailure(err);
  if (bodyFailure) {
    sendError(
      req,
      res,
      new PublicError({
        status: bodyFailure.kind === "too-large" ? 413 : 400,
        code: bodyFailure.kind === "too-large" ? "PAYLOAD_TOO_LARGE" : "MALFORMED_BODY",
        message: bodyFailure.message,
        expected: true,
      })
    );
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
