import type { NextFunction, Request, RequestHandler, Response } from "express";
import { childLogger, newRequestId } from "../../lib/logger.js";

/**
 * Attaches a correlation ID and a request-scoped logger.
 *
 * An inbound x-request-id is honoured so a trace can be followed across the
 * dashboard, the API and the queue. Handlers that learn a campaignId/chunkId
 * should re-child req.log with them, which is what makes those IDs appear on
 * every subsequent line (PRD v2 s3.3 step 2).
 */
export const requestContext: RequestHandler = (req: Request, _res: Response, next: NextFunction) => {
  req.requestId = (req.header("x-request-id") ?? "").trim() || newRequestId();
  req.log = childLogger({ requestId: req.requestId });
  next();
};
