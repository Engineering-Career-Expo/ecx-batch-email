import { Router } from "express";
import { env } from "../../../config/env.js";
import { db } from "../../../db/index.js";
import { qstashChunkPublisher, sdkQStashApi } from "../../../services/campaigns/adapters/qstash.js";
import { formatSender } from "../../../services/campaigns/test-send.js";
import { createBatchEmailSender } from "../../../services/email/index.js";
import type { ChunkFailedDeps } from "../../../services/queue/chunk-failed.js";
import type { SendChunkDeps } from "../../../services/queue/send-chunk.js";
import { defaultWatchdogHeartbeat } from "../../../services/queue/heartbeat.js";
import type { WatchdogDeps } from "../../../services/queue/watchdog.js";
import type { WatchdogSweepDeps } from "../../../services/queue/watchdog-sweep.js";
import { qstashWatchdogQueue } from "../../../services/queue/watchdog-qstash.js";
import { qstashVerifyMiddleware } from "../../middlewares/qstash-verify.js";
import { createChunkFailedHandler } from "./chunk-failed.js";
import { jobRoute } from "./job-route.js";
import { createSendChunkHandler } from "./send-chunk.js";
import { createWatchdogHandler } from "./watchdog.js";
import { createWatchdogSweepHandler } from "./watchdog-sweep.js";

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

export interface InternalJobsRouterOptions {
  sendChunk: SendChunkDeps;
  chunkFailed: ChunkFailedDeps;
  watchdog: WatchdogDeps;
  watchdogSweep: WatchdogSweepDeps;
}

export const defaultSendChunkDeps = (): SendChunkDeps => ({
  db,
  sender: createBatchEmailSender(),
  from: formatSender(env.DEFAULT_SENDER_NAME, env.DEFAULT_SENDER_EMAIL),
  appBaseUrl: env.APP_BASE_URL,
});

export const defaultWatchdogDeps = (): WatchdogDeps => {
  const api = sdkQStashApi();
  return {
    db,
    publisher: qstashChunkPublisher(api),
    queue: qstashWatchdogQueue(api),
    heartbeat: defaultWatchdogHeartbeat(),
  };
};

export const defaultWatchdogSweepDeps = (): WatchdogSweepDeps => ({
  db,
  heartbeat: defaultWatchdogHeartbeat(),
  queue: qstashWatchdogQueue(sdkQStashApi()),
});

/** Production passes nothing; integration tests inject a fake sender and clock. */
export function createInternalJobsRouter(options: Partial<InternalJobsRouterOptions> = {}): Router {
  const router = Router();
  router.use(qstashVerifyMiddleware);

  router.post("/send-chunk", jobRoute(createSendChunkHandler(options.sendChunk ?? defaultSendChunkDeps())));

  router.post("/chunk-failed", jobRoute(createChunkFailedHandler(options.chunkFailed ?? { db })));
  router.post("/watchdog", jobRoute(createWatchdogHandler(options.watchdog ?? defaultWatchdogDeps())));
  router.post(
    "/watchdog-sweep",
    jobRoute(createWatchdogSweepHandler(options.watchdogSweep ?? defaultWatchdogSweepDeps()))
  );

  return router;
}
