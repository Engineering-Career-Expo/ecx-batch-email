import express, { type Express, type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import { env } from "../config/env.js";
import { API_V1_PREFIX, INTERNAL_JOBS_PREFIX, ROUTES } from "../config/constants.js";
import { childLogger, newRequestId } from "../lib/logger.js";

/**
 * Builds the Express application WITHOUT listening on a port, so integration
 * tests can mount it with Supertest and so the same app can be exported as a
 * serverless handler. src/index.ts is the only place that calls listen().
 */
export function createApp(): Express {
  const app = express();

  // Behind a CDN or serverless proxy, req.ip is the proxy's address unless this
  // is set. The login rate limiter keys partly on IP, so without it every user
  // shares one bucket and a single bad actor locks out the whole team.
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  // ---------------------------------------------------------------------
  // Correlation. Every request gets an ID and a logger carrying it; handlers
  // that know campaignId/chunkId re-child the logger with those too.
  // ---------------------------------------------------------------------
  app.use((req: Request, _res: Response, next: NextFunction) => {
    req.requestId = (req.header("x-request-id") ?? "").trim() || newRequestId();
    req.log = childLogger({ requestId: req.requestId });
    next();
  });

  app.use(
    cors({
      origin: env.WEB_ORIGINS,
      // Bearer tokens, not cookies: no credentialed cross-origin requests.
      credentials: false,
    })
  );

  // ---------------------------------------------------------------------
  // Body parsing. ORDER IS LOAD-BEARING.
  //
  // Both signature-verified route classes must verify against the exact bytes
  // received. A global express.json() would consume the stream and leave only a
  // re-serialized object, whose bytes differ from what was signed (key order,
  // whitespace), so every signature check would fail.
  //
  // express.raw() sets req._body, which makes the later express.json()
  // short-circuit rather than re-read the stream.
  // ---------------------------------------------------------------------
  const captureRawBody = (req: Request, _res: Response, next: NextFunction) => {
    if (Buffer.isBuffer(req.body)) req.rawBody = req.body;
    next();
  };

  // QStash job payloads are IDs only (PRD v2 s9.3), so they are tiny. A large
  // body here means a publisher bug or a forged request.
  app.use(INTERNAL_JOBS_PREFIX, express.raw({ type: "*/*", limit: "1mb" }), captureRawBody);
  app.use(`${API_V1_PREFIX}/webhooks`, express.raw({ type: "*/*", limit: "1mb" }), captureRawBody);

  // Everything else. 5mb covers JSON control-plane calls; the 4MB spreadsheet
  // cap (PRD v2 s5.4) is enforced by the upload route's own multipart handling.
  app.use(express.json({ limit: "5mb" }));
  app.use(express.urlencoded({ extended: false, limit: "5mb" }));

  // ---------------------------------------------------------------------
  // Routes. Unauthenticated by design; see docs for the four route classes.
  // ---------------------------------------------------------------------
  app.get(ROUTES.HEALTH, (_req: Request, res: Response) => {
    res.json({ status: "ok", service: "ecx-batch-email-api", env: env.NODE_ENV, uptime: process.uptime() });
  });

  // TODO(unit 3): app.use(INTERNAL_JOBS_PREFIX, qstashVerifyMiddleware, internalJobsRouter)
  // TODO(unit 4): app.use(API_V1_PREFIX, v1Router)   <- requireAuth mounts PER-ROUTER inside,
  //               never on this prefix: PRD v2 s9.5 exempts the Svix webhook
  //               receiver and the public unsubscribe endpoint, and both live
  //               under /api/v1.
  // TODO(unit 5): app.use(`${API_V1_PREFIX}/webhooks`, svixVerifyMiddleware, webhooksRouter)

  app.use((req: Request, res: Response) => {
    res.status(404).json({
      error: { code: "NOT_FOUND", message: `No route for ${req.method} ${req.path}` },
      requestId: req.requestId,
    });
  });

  // TODO(unit 2): app.use(errorHandler) — must be registered LAST and take four
  // arguments, or Express treats it as ordinary middleware and never calls it.

  return app;
}
