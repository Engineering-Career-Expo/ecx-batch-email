import { Router } from "express";
import { qstashVerifyMiddleware } from "../../middlewares/qstash-verify.js";

/**
 * Private job webhook targets. The caller is QStash, never a browser.
 *
 * Verification is mounted on the ROUTER, not on individual routes, so an
 * unsigned request is rejected before any route matching happens — an
 * anonymous caller cannot probe which job endpoints exist.
 *
 * These routes are excluded from bearer auth by design (PRD v2 s6.3.3): the
 * signature is the only access control, and the endpoints are deliberately
 * internet-reachable so QStash can call them.
 */
export const internalJobsRouter: Router = Router();

internalJobsRouter.use(qstashVerifyMiddleware);

// TODO(send-chunk): internalJobsRouter.post("/send-chunk", jobRoute(sendChunkHandler));
// TODO(chunk-failed): internalJobsRouter.post("/chunk-failed", jobRoute(chunkFailedHandler));
// TODO(watchdog): internalJobsRouter.post("/watchdog", jobRoute(watchdogHandler));
