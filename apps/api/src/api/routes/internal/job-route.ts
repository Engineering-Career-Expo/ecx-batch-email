import type { Request, RequestHandler, Response } from "express";
import { DISPATCH_STATUS_CODES, NON_RETRYABLE_HEADER } from "../../../config/constants.js";
import type { JobOutcome } from "../../../lib/job-outcome.js";

export interface JobResponse {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/**
 * Translates a JobOutcome into the HTTP response QStash reads as an
 * instruction about redelivery. Contract: DISPATCH_FLOW.md section 3 step 10.
 *
 * Exported separately from the middleware so it can be unit tested against all
 * six outcomes without HTTP.
 */
export function outcomeToResponse(outcome: JobOutcome): JobResponse {
  switch (outcome.kind) {
    case "committed":
      return { status: DISPATCH_STATUS_CODES.SUCCESS, headers: {}, body: { result: "committed", ...outcome.detail } };

    case "campaign-halted":
      // 200 on purpose. See JobOutcome's docs: consuming the message is what
      // prevents a retry storm across every queued chunk of a paused campaign.
      return {
        status: DISPATCH_STATUS_CODES.PAUSED_OR_CANCELLED_ACK,
        headers: {},
        body: { result: "campaign-halted", chunkStatus: outcome.chunkStatus, reason: outcome.reason },
      };

    case "lease-held":
      return {
        status: DISPATCH_STATUS_CODES.CONCURRENT_LEASE_HELD,
        headers: { "Retry-After": String(outcome.retryAfterSeconds) },
        body: { result: "lease-held" },
      };

    case "rate-limited":
      return {
        status: DISPATCH_STATUS_CODES.RATE_LIMITED,
        headers: { "Retry-After": String(outcome.retryAfterSeconds) },
        body: { result: "rate-limited" },
      };

    case "provider-unavailable":
      return {
        status: DISPATCH_STATUS_CODES.PROVIDER_UNAVAILABLE,
        headers: {},
        body: { result: "provider-unavailable", providerStatus: outcome.providerStatus },
      };

    case "non-retryable":
      // The status and the header always travel together: Upstash documents
      // the header as what makes QStash stop.
      return {
        status: DISPATCH_STATUS_CODES.NON_RETRYABLE,
        headers: { [NON_RETRYABLE_HEADER]: "true" },
        body: { result: "non-retryable", reason: outcome.reason },
      };

    default: {
      // Adding a JobOutcome variant without mapping it fails the BUILD here,
      // rather than silently returning 500 and burning QStash retries.
      const unhandled: never = outcome;
      throw new Error(`Unmapped job outcome: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * Adapts a handler that RETURNS a JobOutcome into an Express handler.
 *
 * Handlers stay pure with respect to HTTP: no res, no status codes, testable
 * as plain async functions. Anything thrown escapes to internalJobErrorHandler
 * and becomes a retryable 500, which is the right default for a surprise.
 */
export function jobRoute(handler: (req: Request) => Promise<JobOutcome>): RequestHandler {
  return (req: Request, res: Response, next) => {
    handler(req)
      .then((outcome) => {
        const { status, headers, body } = outcomeToResponse(outcome);
        for (const [header, value] of Object.entries(headers)) res.setHeader(header, value);
        req.log.info({ outcome: outcome.kind, status }, "Internal job completed");
        res.status(status).json({ ...body, requestId: req.requestId });
      })
      .catch(next);
  };
}
