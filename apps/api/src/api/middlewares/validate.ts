import type { RequestHandler } from "express";
import { z } from "zod";
import { ValidationError } from "../../lib/errors.js";

const uuid = z.string().uuid();

/**
 * Rejects a path parameter that is not a UUID with a 400.
 *
 * Mount it BEFORE anything that queries by the parameter, authorize's track
 * resolver included: Postgres rejects a malformed uuid literal with 22P02,
 * which would otherwise surface as a 500 instead of a client error.
 */
/**
 * Parses req.body with a Zod schema and REPLACES it with the parsed value
 * (trimmed, defaulted, unknown keys rejected by a strict schema).
 *
 * Mount it BEFORE authorize() when the track resolver reads the body: the
 * resolver must see the validated value, not whatever the client sent. A
 * failure reaches publicErrorHandler as a 400.
 */
export function validateBody(schema: z.ZodTypeAny): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req.body ?? {});
    if (!result.success) {
      next(result.error);
      return;
    }
    req.body = result.data;
    next();
  };
}

export function uuidParam(name: string): RequestHandler {
  return (req, _res, next) => {
    if (!uuid.safeParse(req.params[name]).success) {
      next(new ValidationError(`Path parameter "${name}" must be a UUID`, { param: name }));
      return;
    }
    next();
  };
}
