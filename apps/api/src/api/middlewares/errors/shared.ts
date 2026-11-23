import type { Request, Response } from "express";
import { ZodError } from "zod";
import { DISPATCH_STATUS_CODES, NON_RETRYABLE_HEADER } from "../../../config/constants.js";
import { isProduction } from "../../../config/env.js";
import type { AppError } from "../../../lib/errors.js";

/** body-parser failures surface before any handler runs, carrying a `type`. */
export type BodyParserFailure = { kind: "too-large" | "malformed"; type: string; message: string };

export function asBodyParserFailure(err: unknown): BodyParserFailure | null {
  if (!(err instanceof Error)) return null;
  const type = (err as { type?: unknown }).type;
  if (typeof type !== "string") return null;
  if (!type.startsWith("entity.") && type !== "request.aborted" && type !== "encoding.unsupported") {
    return null;
  }
  const tooLarge = type === "entity.too.large";
  return {
    kind: tooLarge ? "too-large" : "malformed",
    type,
    message: tooLarge ? "Request body exceeds the allowed size" : "Request body could not be parsed",
  };
}

export function asZodError(err: unknown): ZodError | null {
  return err instanceof ZodError ? err : null;
}

export function describeUnknown(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Writes the response and logs it. Every route class shares this, so the error
 * envelope and the logging rules cannot drift between them.
 */
export function sendError(req: Request, res: Response, error: AppError): void {
  // req.log already carries requestId, plus campaignId/chunkId once a job
  // handler has re-childed it — which is how correlation IDs reach every line.
  const log = req.log;
  const payload = {
    err: error,
    status: error.status,
    code: error.code,
    method: req.method,
    path: req.path,
  };

  if (error.expected) log.warn(payload, error.message);
  else log.error(payload, error.message);

  for (const [header, value] of Object.entries(error.headers ?? {})) {
    res.setHeader(header, value);
  }

  // Upstash documents the non-retryable contract as a 489 status AND this
  // header, describing the header as the trigger. They always travel together.
  if (error.status === DISPATCH_STATUS_CODES.NON_RETRYABLE) {
    res.setHeader(NON_RETRYABLE_HEADER, "true");
  }

  // Never leak an unexpected failure's text or shape to a caller.
  const hideDetail = isProduction && !error.expected;

  res.status(error.status).json({
    error: {
      code: error.code,
      message: hideDetail ? "Internal server error" : error.message,
      ...(error.details !== undefined && !hideDetail ? { details: error.details } : {}),
    },
    requestId: req.requestId,
  });
}
