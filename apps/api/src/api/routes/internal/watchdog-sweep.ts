import type { Request } from "express";
import type { JobOutcome } from "../../../lib/job-outcome.js";
import { runWatchdogSweep, type WatchdogSweepDeps } from "../../../services/queue/watchdog-sweep.js";

/**
 * POST /internal/jobs/watchdog-sweep, called hourly by the QStash schedule.
 * The router has already verified the signature; the body carries nothing.
 */
export function createWatchdogSweepHandler(deps: WatchdogSweepDeps) {
  return async (req: Request): Promise<JobOutcome> => runWatchdogSweep(deps, req.log.child({ job: "watchdog-sweep" }));
}
