import type { Request } from "express";
import { z } from "zod";
import { nonRetryable, type JobOutcome } from "../../../lib/job-outcome.js";
import { runWatchdog, type WatchdogDeps } from "../../../services/queue/watchdog.js";

/**
 * The watchdog message body. Dispatch, resume and retry-failed arm run 0 with
 * { campaignId, epoch } (services/campaigns/adapters/qstash.ts
 * watchdogMessage); later runs add `run` (services/queue/watchdog-qstash.ts).
 */
export const watchdogBodySchema = z.object({
  campaignId: z.string().uuid(),
  epoch: z.number().int().min(0),
  run: z.number().int().min(0).default(0),
});

/** POST /internal/jobs/watchdog. The router has already verified the signature. */
export function createWatchdogHandler(deps: WatchdogDeps) {
  return async (req: Request): Promise<JobOutcome> => {
    const body = parseBody(req.rawBody);
    if (!body.success) {
      req.log.error({ issues: body.error.issues }, "watchdog: signed body is not a valid job payload");
      return nonRetryable("INVALID_JOB_PAYLOAD", body.error.issues);
    }

    const log = req.log.child({ campaignId: body.data.campaignId, epoch: body.data.epoch, run: body.data.run });
    return runWatchdog(body.data, deps, log);
  };
}

function parseBody(raw: Buffer | undefined) {
  let json: unknown;
  try {
    json = JSON.parse(raw?.toString("utf8") ?? "");
  } catch {
    json = undefined;
  }
  return watchdogBodySchema.safeParse(json);
}
