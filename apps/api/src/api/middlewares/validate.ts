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
export function uuidParam(name: string): RequestHandler {
  return (req, _res, next) => {
    if (!uuid.safeParse(req.params[name]).success) {
      next(new ValidationError(`Path parameter "${name}" must be a UUID`, { param: name }));
      return;
    }
    next();
  };
}
