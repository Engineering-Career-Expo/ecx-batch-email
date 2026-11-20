import type { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * Express 4 does not forward rejected promises to the error handler: a throw
 * inside an `async` handler is an unhandled rejection, the response is never
 * written, and the request hangs until the platform times it out. Express 5
 * fixed this; we are on 4.21.x.
 *
 * Wrap EVERY async route handler and async middleware in this.
 *
 *   router.post("/dispatch", asyncHandler(async (req, res) => { ... }));
 */
export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}
