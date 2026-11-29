import { and, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { campaignRecipients, campaigns, dispatchChunks } from "../../db/schema.js";
import { ConflictError, NotFoundError } from "../../lib/errors.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import type { ControlDeps, Queryable, Transaction } from "./ports.js";
import { publishPlannedChunks } from "./publish-planned.js";
import { countChunks, currentEpoch, type ChunkStatus } from "./queries.js";

/**
 * Pause, resume, cancel and retry-failed (PRD v2 s3.5, DISPATCH_FLOW s6).
 *
 * Every transition runs in one transaction that first locks the campaign row,
 * so transitions on the same campaign (and dispatch) are serialised and each
 * decision is made on the status it then changes. QStash is only called after
 * commit, and every republish goes through publishPlannedChunks.
 *
 * Who acted is written in the same transaction as the change: dispatched_by /
 * dispatched_at (dispatch.ts), paused_by and cancelled_by. Each transition also
 * writes a structured log line with the detail the columns do not carry.
 */

export const LIFECYCLE_CONFLICT = {
  INVALID_STATUS: "INVALID_STATUS",
  RESUME_FIRST: "RESUME_FIRST",
  NO_RETRYABLE_CHUNKS: "NO_RETRYABLE_CHUNKS",
} as const;

/**
 * Resend keeps an idempotency key for 24 hours (DISPATCH_FLOW s4). A FAILED
 * chunk may have been sent before it failed, so it is only safe to retry while
 * its key is still honoured. The hour of margin covers the time the retried
 * message can spend queued and retrying before it reaches Resend. Older chunks
 * are left for operator review, never auto-retried.
 */
export const RETRY_WINDOW_HOURS = 23;

type CampaignStatus = (typeof campaigns.status.enumValues)[number];

const invalidStatus = (action: string, status: CampaignStatus) =>
  new ConflictError(`A ${status} campaign cannot be ${action}.`, { reason: LIFECYCLE_CONFLICT.INVALID_STATUS, status });

async function lockCampaign(tx: Transaction, campaignId: string): Promise<CampaignStatus> {
  const [row] = await tx
    .select({ status: campaigns.status })
    .from(campaigns)
    .where(eq(campaigns.id, campaignId))
    .for("update");
  if (!row) throw new NotFoundError("Campaign not found");
  return row.status;
}

type CampaignAudit = Pick<typeof campaigns.$inferInsert, "pausedBy" | "cancelledBy">;

/** Status change plus its audit column, in one statement on the locked row. */
async function setStatus(tx: Transaction, campaignId: string, status: CampaignStatus, audit: CampaignAudit = {}): Promise<void> {
  await tx.update(campaigns).set({ status, ...audit, updatedAt: sql`now()` }).where(eq(campaigns.id, campaignId));
}

/** Chunks a handler is executing right now: the "Finishing in-flight batch..." count. */
async function countInFlight(q: Queryable, campaignId: string): Promise<number> {
  const [row] = await q
    .select({ count: sql<number>`count(*)::int` })
    .from(dispatchChunks)
    .where(
      and(
        eq(dispatchChunks.campaignId, campaignId),
        eq(dispatchChunks.status, "SENDING"),
        gt(dispatchChunks.leaseUntil, sql`now()`)
      )
    );
  return row?.count ?? 0;
}

/**
 * Opens a new epoch for a republish: campaigns.epoch + 1, optionally with a
 * status change in the same statement. Only the chunks the caller republishes
 * are then stamped with it; every other chunk keeps its epoch, and with it the
 * dedup ID of its live QStash message. Each resume or retry therefore gets a
 * strictly higher epoch, so fresh dedup IDs for its chunks and its watchdog,
 * even when it resets no chunk. The caller must hold the campaign row lock.
 */
async function advanceEpoch(tx: Transaction, campaignId: string, status?: CampaignStatus): Promise<number> {
  const [row] = await tx
    .update(campaigns)
    .set({ epoch: sql`${campaigns.epoch} + 1`, ...(status ? { status } : {}), updatedAt: sql`now()` })
    .where(eq(campaigns.id, campaignId))
    .returning({ epoch: campaigns.epoch });
  if (!row) throw new NotFoundError("Campaign not found");
  return row.epoch;
}

/** After commit: watchdog first, then the chunks (same order as dispatch). */
async function armAndPublish(campaignId: string, epoch: number, deps: ControlDeps, log: Logger) {
  let watchdogArmed = true;
  try {
    await deps.watchdog.arm(campaignId, epoch);
  } catch (err) {
    watchdogArmed = false;
    log.error({ err, epoch }, "Could not arm the watchdog; relying on the safety-net schedule");
  }
  const outcome = await publishPlannedChunks(campaignId, deps, log);
  return { watchdogArmed, ...outcome };
}

// ---------------------------------------------------------------------------
// Pause (DISPATCH_FLOW s6.1)
// ---------------------------------------------------------------------------

export interface PauseResult {
  campaignId: string;
  status: CampaignStatus;
  /** False when the campaign was already paused. */
  changed: boolean;
  /** Chunks still finishing inside their lease. */
  inFlightChunks: number;
}

/**
 * SENDING -> PAUSED. Nothing is sent to QStash: queued deliveries meet the
 * handler's state gate, mark their chunk HELD and are acknowledged; chunks
 * already inside their lease finish.
 */
export async function pauseCampaign(
  campaignId: string,
  user: AuthenticatedUser,
  deps: ControlDeps,
  log: Logger
): Promise<PauseResult> {
  const { status, changed } = await deps.db.transaction(async (tx) => {
    const current = await lockCampaign(tx, campaignId);
    if (current === "PAUSED" || current === "PAUSED_ERROR") return { status: current, changed: false };
    if (current !== "SENDING") throw invalidStatus("paused", current);
    await setStatus(tx, campaignId, "PAUSED", { pausedBy: user.id });
    return { status: "PAUSED" as const, changed: true };
  });

  if (changed) log.info({ event: "campaign.paused", userId: user.id }, "Campaign paused");
  return { campaignId, status, changed, inFlightChunks: await countInFlight(deps.db, campaignId) };
}

// ---------------------------------------------------------------------------
// Resume (DISPATCH_FLOW s6.2)
// ---------------------------------------------------------------------------

export interface ResumeResult {
  campaignId: string;
  status: CampaignStatus;
  /** False for an already-SENDING campaign (only a leftover publish may have run). */
  changed: boolean;
  epoch: number;
  /** HELD or never-published chunks set back to PLANNED under the new epoch. */
  republishedChunks: number;
  /** Chunks this call moved to QUEUED. */
  publishedChunks: number;
  watchdogArmed: boolean | null;
}

/**
 * PAUSED / PAUSED_ERROR -> SENDING. HELD chunks, and any PLANNED chunk a pause
 * stopped before it was published, go back to PLANNED under epoch + 1 and are
 * republished. QUEUED and RETRY chunks keep their live QStash messages, which
 * now pass the gate. The Resend key is never touched, so a HELD chunk that had
 * partly sent cannot send twice.
 *
 * On a SENDING campaign it is idempotent, except that it finishes a previous
 * resume whose publish failed part-way (PLANNED chunks left over).
 */
export async function resumeCampaign(
  campaignId: string,
  user: AuthenticatedUser,
  deps: ControlDeps,
  log: Logger
): Promise<{ result: ResumeResult; accepted: boolean }> {
  const transition = await deps.db.transaction(async (tx) => {
    const current = await lockCampaign(tx, campaignId);
    if (current === "SENDING") return null;
    if (current !== "PAUSED" && current !== "PAUSED_ERROR") throw invalidStatus("resumed", current);

    const epoch = await advanceEpoch(tx, campaignId, "SENDING");
    const reset = await tx
      .update(dispatchChunks)
      .set({ status: "PLANNED", epoch, qstashMessageId: null, leaseUntil: null, updatedAt: sql`now()` })
      .where(and(eq(dispatchChunks.campaignId, campaignId), inArray(dispatchChunks.status, ["HELD", "PLANNED"])))
      .returning({ id: dispatchChunks.id });
    return { from: current, epoch, republishedChunks: reset.length };
  });

  if (!transition) {
    const epoch = await currentEpoch(deps.db, campaignId);
    if ((await countChunks(deps.db, campaignId, "PLANNED")) === 0) {
      return {
        accepted: false,
        result: { campaignId, status: "SENDING", changed: false, epoch, republishedChunks: 0, publishedChunks: 0, watchdogArmed: null },
      };
    }
    log.info({ event: "campaign.resume_retried", userId: user.id }, "Republishing PLANNED chunks left by an incomplete publish");
    const published = await armAndPublish(campaignId, epoch, deps, log);
    return {
      accepted: true,
      result: {
        campaignId,
        status: (published.haltedAtStatus as CampaignStatus | null) ?? "SENDING",
        changed: false,
        epoch,
        republishedChunks: 0,
        publishedChunks: published.publishedChunks,
        watchdogArmed: published.watchdogArmed,
      },
    };
  }

  log.info(
    { event: "campaign.resumed", userId: user.id, from: transition.from, epoch: transition.epoch, republishedChunks: transition.republishedChunks },
    "Campaign resumed"
  );
  const published = await armAndPublish(campaignId, transition.epoch, deps, log);
  return {
    accepted: true,
    result: {
      campaignId,
      status: (published.haltedAtStatus as CampaignStatus | null) ?? "SENDING",
      changed: true,
      epoch: transition.epoch,
      republishedChunks: transition.republishedChunks,
      publishedChunks: published.publishedChunks,
      watchdogArmed: published.watchdogArmed,
    },
  };
}

// ---------------------------------------------------------------------------
// Cancel (DISPATCH_FLOW s6.3)
// ---------------------------------------------------------------------------

export interface CancelResult {
  campaignId: string;
  status: "CANCELLED";
  /** False when the campaign was already cancelled. */
  changed: boolean;
  cancelledChunks: number;
  cancelledRecipients: number;
  /** Chunks still inside their lease; they finish and commit what they sent. */
  inFlightChunks: number;
  /** Queued QStash messages actually deleted. Best effort; the status gate is what stops delivery. */
  queueMessagesCancelled: number;
}

/** Chunk states that have not started executing and so can simply be cancelled. */
const CANCELLABLE_CHUNKS = ["PLANNED", "QUEUED", "RETRY", "HELD"] as const satisfies readonly ChunkStatus[];

/**
 * What cancel takes: every unstarted chunk, plus SENDING chunks whose lease has
 * expired (DISPATCH_FLOW s6.3 step 3). An expired lease means the handler that
 * claimed the chunk is gone (the lease outlasts the handler timeout), so
 * nothing will commit it. Left alone, it would stay SENDING and could be
 * reclaimed later. A chunk still inside its lease is left to finish.
 */
const cancellableChunk = (campaignId: string) =>
  and(
    eq(dispatchChunks.campaignId, campaignId),
    or(
      inArray(dispatchChunks.status, [...CANCELLABLE_CHUNKS]),
      and(eq(dispatchChunks.status, "SENDING"), lt(dispatchChunks.leaseUntil, sql`now()`))
    )
  );

/**
 * DRAFT / SENDING / PAUSED / PAUSED_ERROR -> CANCELLED. Recipients still
 * PENDING become CANCELLED (DISPATCH_FLOW s6.3 step 3), and so do unstarted
 * chunks and SENDING chunks whose lease has expired. A chunk still inside its
 * lease finishes, and its commit marks its recipients SENT by id, which is the
 * true outcome. Queued messages are deleted from QStash after commit, best
 * effort.
 */
export async function cancelCampaign(
  campaignId: string,
  user: AuthenticatedUser,
  deps: ControlDeps,
  log: Logger
): Promise<CancelResult> {
  const outcome = await deps.db.transaction(async (tx) => {
    const current = await lockCampaign(tx, campaignId);
    if (current === "CANCELLED") return null;
    if (current === "COMPLETED" || current === "COMPLETED_WITH_ERRORS") throw invalidStatus("cancelled", current);

    await setStatus(tx, campaignId, "CANCELLED", { cancelledBy: user.id });

    const chunks = await tx
      .update(dispatchChunks)
      .set({ status: "CANCELLED", leaseUntil: null, updatedAt: sql`now()` })
      .where(cancellableChunk(campaignId))
      .returning({ messageId: dispatchChunks.qstashMessageId });

    const recipients = await tx
      .update(campaignRecipients)
      .set({ status: "CANCELLED" })
      .where(and(eq(campaignRecipients.campaignId, campaignId), eq(campaignRecipients.status, "PENDING")))
      .returning({ id: campaignRecipients.id });

    return {
      from: current,
      cancelledChunks: chunks.length,
      cancelledRecipients: recipients.length,
      messageIds: chunks.flatMap((c) => (c.messageId ? [c.messageId] : [])),
    };
  });

  const inFlightChunks = await countInFlight(deps.db, campaignId);
  if (!outcome) {
    return { campaignId, status: "CANCELLED", changed: false, cancelledChunks: 0, cancelledRecipients: 0, inFlightChunks, queueMessagesCancelled: 0 };
  }

  log.info(
    {
      event: "campaign.cancelled",
      userId: user.id,
      from: outcome.from,
      cancelledChunks: outcome.cancelledChunks,
      cancelledRecipients: outcome.cancelledRecipients,
    },
    "Campaign cancelled"
  );

  let queueMessagesCancelled = 0;
  if (outcome.messageIds.length > 0) {
    try {
      queueMessagesCancelled = await deps.canceller.cancelMessages(outcome.messageIds);
    } catch (err) {
      // The port promises not to throw; if an implementation does, the
      // cancellation itself has still happened in the database.
      log.warn({ err }, "Queue message cancellation failed; the status gate will stop delivery");
    }
  }

  return {
    campaignId,
    status: "CANCELLED",
    changed: true,
    cancelledChunks: outcome.cancelledChunks,
    cancelledRecipients: outcome.cancelledRecipients,
    inFlightChunks,
    queueMessagesCancelled,
  };
}

// ---------------------------------------------------------------------------
// Retry failed chunks (PRD v2 s3.5 "Final failure")
// ---------------------------------------------------------------------------

export interface SkippedChunk {
  chunkId: string;
  chunkIndex: number;
  reason: "IDEMPOTENCY_WINDOW_EXPIRED";
  firstAttemptAt: string | null;
}

export interface RetryFailedResult {
  campaignId: string;
  status: CampaignStatus;
  epoch: number;
  retriedChunks: number;
  recipientsReset: number;
  skipped: SkippedChunk[];
  publishedChunks: number;
  watchdogArmed: boolean;
}

/**
 * Republishes FAILED chunks that are still inside Resend's idempotency window.
 * Each goes back to PLANNED under a new epoch with its attempt count and lease
 * cleared. first_attempt_at and send_set are kept: the retry re-sends exactly
 * the frozen payload under the same Resend key, so anything that did go out
 * the first time is not sent again. Its FAILED recipients return to PENDING
 * and leave failed_count. NEEDS_REVIEW chunks are never touched.
 *
 * SENDING or COMPLETED_WITH_ERRORS (which returns to SENDING). A paused
 * campaign must be resumed first: republished chunks would only be HELD.
 */
export async function retryFailedChunks(
  campaignId: string,
  user: AuthenticatedUser,
  deps: ControlDeps,
  log: Logger
): Promise<RetryFailedResult> {
  const outcome = await deps.db.transaction(async (tx) => {
    const current = await lockCampaign(tx, campaignId);
    if (current === "PAUSED" || current === "PAUSED_ERROR") {
      throw new ConflictError("Resume the campaign before retrying failed chunks.", {
        reason: LIFECYCLE_CONFLICT.RESUME_FIRST,
        status: current,
      });
    }
    if (current !== "SENDING" && current !== "COMPLETED_WITH_ERRORS") throw invalidStatus("retried", current);

    // Window evaluated on the database clock, the clock that wrote first_attempt_at.
    const failed = await tx
      .select({
        id: dispatchChunks.id,
        chunkIndex: dispatchChunks.chunkIndex,
        firstAttemptAt: dispatchChunks.firstAttemptAt,
        eligible: sql<boolean>`(${dispatchChunks.firstAttemptAt} is null or ${dispatchChunks.firstAttemptAt} > now() - make_interval(hours => ${RETRY_WINDOW_HOURS}))`,
      })
      .from(dispatchChunks)
      .where(and(eq(dispatchChunks.campaignId, campaignId), eq(dispatchChunks.status, "FAILED")))
      .orderBy(dispatchChunks.chunkIndex);

    const eligibleIds = failed.filter((c) => c.eligible).map((c) => c.id);
    const skipped: SkippedChunk[] = failed
      .filter((c) => !c.eligible)
      .map((c) => ({
        chunkId: c.id,
        chunkIndex: c.chunkIndex,
        reason: "IDEMPOTENCY_WINDOW_EXPIRED",
        firstAttemptAt: c.firstAttemptAt ? c.firstAttemptAt.toISOString() : null,
      }));

    if (eligibleIds.length === 0) {
      throw new ConflictError("There are no failed chunks that can be retried safely.", {
        reason: LIFECYCLE_CONFLICT.NO_RETRYABLE_CHUNKS,
        skipped,
      });
    }

    const epoch = await advanceEpoch(tx, campaignId, "SENDING");

    const retried = await tx
      .update(dispatchChunks)
      .set({
        status: "PLANNED",
        epoch,
        attemptCount: 0,
        leaseUntil: null,
        nextAttemptAt: null,
        qstashMessageId: null,
        updatedAt: sql`now()`,
      })
      .where(and(inArray(dispatchChunks.id, eligibleIds), eq(dispatchChunks.status, "FAILED")))
      .returning({ id: dispatchChunks.id });

    const reset = await tx
      .update(campaignRecipients)
      .set({ status: "PENDING" })
      .where(
        and(
          eq(campaignRecipients.campaignId, campaignId),
          eq(campaignRecipients.status, "FAILED"),
          sql`${campaignRecipients.id} in (
            select unnest(${dispatchChunks.recipientIds}) from ${dispatchChunks}
            where ${inArray(dispatchChunks.id, eligibleIds)}
          )`
        )
      )
      .returning({ id: campaignRecipients.id });

    await tx
      .update(campaigns)
      .set({
        failedCount: sql`greatest(${campaigns.failedCount} - ${reset.length}, 0)`,
        updatedAt: sql`now()`,
      })
      .where(eq(campaigns.id, campaignId));

    return { from: current, epoch, retriedChunks: retried.length, recipientsReset: reset.length, skipped };
  });

  log.info(
    {
      event: "campaign.failed_chunks_retried",
      userId: user.id,
      from: outcome.from,
      epoch: outcome.epoch,
      retriedChunks: outcome.retriedChunks,
      recipientsReset: outcome.recipientsReset,
      skippedChunks: outcome.skipped.length,
    },
    "Failed chunks queued for retry"
  );

  const published = await armAndPublish(campaignId, outcome.epoch, deps, log);
  return {
    campaignId,
    status: (published.haltedAtStatus as CampaignStatus | null) ?? "SENDING",
    epoch: outcome.epoch,
    retriedChunks: outcome.retriedChunks,
    recipientsReset: outcome.recipientsReset,
    skipped: outcome.skipped,
    publishedChunks: published.publishedChunks,
    watchdogArmed: published.watchdogArmed,
  };
}
