import type { ErrorRequestHandler } from "express";
import { JobError, NonRetryableError, isJobError } from "../../../lib/errors.js";
import { asBodyParserFailure, describeUnknown, sendError } from "./shared.js";

/**
 * Error handler for /internal/jobs/*, where the caller is QStash, not a human.
 * Mount on the internal router, after its routes.
 *
 * Every status here is an instruction about redelivery:
 *   489 + header  stop permanently (and fire the failure callback)
 *   503 / 429     retry, honouring Retry-After
 *   500           retry with backoff until the retry cap, then the DLQ
 *   2xx           consumed; never retried
 *
 * Contract: docs/DISPATCH_FLOW.md section 3 step 10.
 */
export const internalJobErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  // JobErrors already carry the exact status and headers QStash should see.
  if (isJobError(err)) {
    sendError(req, res, err);
    return;
  }

  // A body that cannot be parsed can never be signature-verified either, so no
  // redelivery of these same bytes can succeed. This is the classic poison
  // message: deterministic, therefore non-retryable. Job payloads are IDs only
  // (PRD v2 s9.3), so an oversized body means a publisher bug or a forgery.
  const bodyFailure = asBodyParserFailure(err);
  if (bodyFailure) {
    sendError(req, res, new NonRetryableError(bodyFailure.message, { bodyParserType: bodyFailure.type }));
    return;
  }

  // Everything else stays RETRYABLE. At a generic catch site a transient
  // failure (cold start, pooler blip) is indistinguishable from a permanent
  // one, and dropping a chunk is worse than retrying it: the retry cap and the
  // failure callback bound the cost.
  sendError(
    req,
    res,
    new JobError({
      status: 500,
      code: "INTERNAL_ERROR",
      message: describeUnknown(err),
      cause: err,
      expected: false,
    })
  );
};
