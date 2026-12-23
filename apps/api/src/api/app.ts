import express, { type Express, type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import { env } from "../config/env.js";
import { API_V1_PREFIX, INTERNAL_JOBS_PREFIX, ROUTES } from "../config/constants.js";
import { requestContext } from "./middlewares/request-context.js";
import { createInternalJobsRouter, type InternalJobsRouterOptions } from "./routes/internal/index.js";
import { createV1Router, type V1RouterOptions } from "./routes/v1/index.js";
import { createWebhooksRouter, type WebhooksRouterOptions } from "./routes/v1/webhooks.js";
import {
  fallbackErrorHandler,
  internalJobErrorHandler,
  notFoundHandler,
  publicErrorHandler,
  webhookErrorHandler,
} from "./middlewares/errors/index.js";

const WEBHOOKS_PREFIX = `${API_V1_PREFIX}/webhooks`;

/**
 * Builds the Express application WITHOUT listening on a port, so integration
 * tests can mount it with Supertest and the same app can be exported as a
 * serverless handler. src/index.ts is the only place that calls listen().
 *
 * The three route classes each own their body parsing AND their error handler,
 * mounted at their own prefix. Express's router decides which applies, so no
 * code inspects req.path to work out how a failure should be reported.
 *
 * `v1` overrides the control plane's dependencies (queue, email, auth,
 * limiter), `webhooks` the receiver's database, and `internal` the job
 * handlers' (email sender, clock), so integration tests can inject fakes or
 * failures; production passes none of them.
 */
export interface AppOptions {
  internal?: Partial<InternalJobsRouterOptions>;
  v1?: Partial<V1RouterOptions>;
  webhooks?: Partial<WebhooksRouterOptions>;
}

export function createApp(options: AppOptions = {}): Express {
  const app = express();

  // Behind a CDN or serverless proxy req.ip is the proxy's address unless this
  // is set. The login rate limiter keys partly on IP, so without it every user
  // shares one bucket and a single bad actor locks out the whole team.
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(requestContext);
  app.use(
    cors({
      origin: env.WEB_ORIGINS,
      // Bearer tokens, not cookies: no credentialed cross-origin requests.
      credentials: false,
    })
  );

  // ---------------------------------------------------------------------
  // Class 1 — internal job routes. Caller is QStash. Signature-verified.
  //
  // Raw body: QStash signs the exact bytes. A JSON parse here would leave only
  // a re-serialized object whose bytes differ (key order, whitespace), so every
  // signature check would fail. express.raw sets req._body, which makes the
  // later express.json short-circuit instead of re-reading the stream.
  // ---------------------------------------------------------------------
  app.use(INTERNAL_JOBS_PREFIX, express.raw({ type: "*/*", limit: "1mb" }), captureRawBody);
  app.use(INTERNAL_JOBS_PREFIX, createInternalJobsRouter(options.internal));
  app.use(INTERNAL_JOBS_PREFIX, internalJobErrorHandler);

  // ---------------------------------------------------------------------
  // Class 2 — webhook receiver. Caller is Resend via Svix. Also raw-bodied.
  // Registered BEFORE the /api/v1 handler so the more specific prefix wins.
  // ---------------------------------------------------------------------
  app.use(WEBHOOKS_PREFIX, express.raw({ type: "*/*", limit: "1mb" }), captureRawBody);
  app.use(WEBHOOKS_PREFIX, createWebhooksRouter(options.webhooks));
  app.use(WEBHOOKS_PREFIX, webhookErrorHandler);

  // ---------------------------------------------------------------------
  // Class 3 — public control plane, plus everything else.
  // 5mb covers JSON control-plane calls; the 4MB spreadsheet cap (PRD v2 s5.4)
  // is enforced by the upload route's own multipart handling.
  // ---------------------------------------------------------------------
  app.use(express.json({ limit: "5mb" }));
  app.use(express.urlencoded({ extended: false, limit: "5mb" }));

  app.get(ROUTES.HEALTH, (_req: Request, res: Response) => {
    res.json({ status: "ok", service: "ecx-batch-email-api", env: env.NODE_ENV, uptime: process.uptime() });
  });

  // requireAuth mounts PER-ROUTER inside the v1 router, never on this prefix:
  // PRD v2 s9.5 exempts the Svix webhook receiver and the public unsubscribe
  // endpoint from bearer auth, and both live under /api/v1. The webhooks mount
  // above matches its more specific prefix first.
  app.use(API_V1_PREFIX, createV1Router(options.v1));
  app.use(API_V1_PREFIX, publicErrorHandler);

  app.use(notFoundHandler);
  app.use(fallbackErrorHandler);

  return app;
}

/** express.raw leaves the bytes on req.body; the verifiers read req.rawBody. */
function captureRawBody(req: Request, _res: Response, next: NextFunction): void {
  if (Buffer.isBuffer(req.body)) req.rawBody = req.body;
  next();
}
