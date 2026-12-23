import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import { WATCHDOG_CONFIG } from "../../config/constants.js";
import { campaigns } from "../../db/schema.js";
import { committed, providerUnavailable, type JobOutcome } from "../../lib/job-outcome.js";
import type { Database } from "../campaigns/ports.js";
import type { Heartbeat, WatchdogHeartbeat } from "./heartbeat.js";
import type { WatchdogQueue } from "./watchdog.js";

/**
 * POST /internal/jobs/watchdog-sweep: the hourly safety net (DISPATCH_FLOW s7).
 * A QStash Schedule calls it (scripts/qstash-schedules.ts). It revives the
 * watchdog chain of any SENDING campaign whose chain has stopped: three failed
 * re-arms in a row, a lost delayed message, or a dispatch whose arm failed.
 *
 * It only re-arms; the revived run does the recovery work. It never starts a
 * parallel chain on purpose: it arms the run the dead chain would have armed
 * next (last beat's run + 1, at the campaign's epoch), so if the chain was only
 * slow rather than dead, both publish the same dedup ID
 * (watchdog_{id}_e{epoch}_r{run}) and QStash keeps one.
 */

export interface WatchdogSweepDeps {
  db: Database;
  heartbeat: WatchdogHeartbeat;
  queue: Pick<WatchdogQueue, "rearm">;
  /** Epoch ms. Injected for tests. */
  now?: () => number;
}

export type SweepDecision =
  | { revive: false }
  /** `run` is the run to arm: 0 for a chain with no beat at this epoch, otherwise last + 1. */
  | { revive: true; run: number; reason: "NO_HEARTBEAT" | "OLDER_EPOCH" | "STALE" };

/** Pure: is this campaign's chain alive, and if not, which run revives it? */
export function sweepDecision(campaignEpoch: number, beat: Heartbeat | undefined, now: number): SweepDecision {
  // No beat: dispatch's run 0 may not have fired yet, or it was never armed.
  // Arming run 0 is right either way: it shares dispatch's dedup ID.
  if (!beat) return { revive: true, run: 0, reason: "NO_HEARTBEAT" };
  // Resume / retry-failed moved the epoch; the new chain starts at run 0 (same
  // ID they armed). An old chain retires on its own at its next run.
  if (beat.epoch !== campaignEpoch) return { revive: true, run: 0, reason: "OLDER_EPOCH" };
  if (now - beat.at <= WATCHDOG_CONFIG.HEARTBEAT_STALE_SECONDS * 1000) return { revive: false };
  return { revive: true, run: beat.run + 1, reason: "STALE" };
}

export async function runWatchdogSweep(deps: WatchdogSweepDeps, log: Logger): Promise<JobOutcome> {
  const now = (deps.now ?? Date.now)();

  const sending = await deps.db
    .select({ id: campaigns.id, epoch: campaigns.epoch })
    .from(campaigns)
    .where(eq(campaigns.status, "SENDING"));

  if (sending.length === 0) {
    log.info("watchdog-sweep: no SENDING campaigns");
    return committed({ sending: 0, alive: 0, revived: 0, failed: 0 });
  }

  // A Redis outage is no reason to skip the safety net: with no beats, every
  // campaign looks dead, and re-arming a live chain's run 0 at worst adds one
  // short-lived extra chain (it retires at completion like any other).
  let beats: Map<string, Heartbeat>;
  try {
    beats = await deps.heartbeat.read(sending.map((c) => c.id));
  } catch (err) {
    log.error({ err }, "watchdog-sweep: heartbeat read failed; treating every chain as lost");
    beats = new Map();
  }

  let alive = 0;
  const revived: { campaignId: string; run: number; reason: string }[] = [];
  const failed: string[] = [];

  for (const campaign of sending) {
    const decision = sweepDecision(campaign.epoch, beats.get(campaign.id), now);
    if (!decision.revive) {
      alive++;
      continue;
    }
    try {
      await deps.queue.rearm(campaign.id, campaign.epoch, decision.run);
      revived.push({ campaignId: campaign.id, run: decision.run, reason: decision.reason });
    } catch (err) {
      failed.push(campaign.id);
      log.error({ err, campaignId: campaign.id, epoch: campaign.epoch }, "watchdog-sweep: could not re-arm");
    }
  }

  const summary = { sending: sending.length, alive, revived: revived.length, failed: failed.length };
  if (revived.length > 0) log.warn({ ...summary, revivedChains: revived }, "watchdog-sweep: revived watchdog chains");
  else log.info(summary, "watchdog-sweep: every chain alive");

  // QStash retries the sweep; campaigns already re-armed dedup on the retry.
  if (failed.length > 0) return providerUnavailable(undefined, "WATCHDOG_SWEEP_INCOMPLETE");
  return committed(summary);
}
