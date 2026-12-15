import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { WATCHDOG_CONFIG } from "../../config/constants.js";
import { campaigns, dispatchChunks } from "../../db/schema.js";
import { committed, providerUnavailable, type JobOutcome } from "../../lib/job-outcome.js";
import type { ChunkPublisher, Database, PublishedChunk } from "../campaigns/ports.js";
import { publishPlannedChunks } from "../campaigns/publish-planned.js";
import type { CampaignStatus, ChunkStatus } from "../campaigns/queries.js";
import type { WatchdogHeartbeat } from "./heartbeat.js";

/**
 * POST /internal/jobs/watchdog: one run of a campaign's self-rescheduling
 * watchdog (DISPATCH_FLOW s7). Dispatch, resume and retry-failed arm run 0 at
 * the campaign's epoch; every run that finds work still in flight arms the
 * next one, so the chain lives exactly as long as the campaign is SENDING.
 *
 * Each run, in order:
 *   1. escalates chunks unresolved past the ambiguity window to NEEDS_REVIEW
 *      (s4): Resend's idempotency key is about to expire, so they are never
 *      retried automatically;
 *   2. re-plans HELD chunks a delivery parked after a resume had already run
 *      (a pause/resume race), so they are not stranded;
 *   3. resets SENDING chunks whose lease expired (their handler died) to RETRY
 *      and republishes them, along with QUEUED / RETRY chunks whose QStash
 *      message has evidently been lost;
 *   4. publishes PLANNED chunks (a dispatch or resume whose publish failed);
 *   5. reconciles sent_count / failed_count from recipient rows, and marks the
 *      campaign COMPLETED or COMPLETED_WITH_ERRORS once every chunk is terminal.
 *
 * Every step is idempotent and safe to run concurrently with send-chunk:
 * a republished chunk still has to win the lease, sends its frozen send set,
 * and carries the same Resend Idempotency-Key. A run that fails part-way is
 * simply run again (QStash retry, or the next run).
 */

export interface WatchdogInput {
  campaignId: string;
  /** The campaign epoch this chain was armed for. A bumped epoch retires it. */
  epoch: number;
  /** Position in the chain, from 0. Part of the next run's dedup ID. */
  run: number;
}

export interface RepublishableChunk {
  id: string;
  epoch: number;
  /**
   * The chunk's attempt_count, part of the dedup ID. The original publish used
   * chunk_{id}_e{epoch}, which QStash would drop as a duplicate for 10 minutes;
   * the attempt number makes each recovery a new message while a QStash retry
   * of the same watchdog run stays a duplicate.
   */
  attempt: number;
}

/** The queue operations only the watchdog needs. Implemented in ./watchdog-qstash.ts. */
export interface WatchdogQueue {
  /** One result per chunk, or rejects (in which case none count as published). */
  republishChunks(campaignId: string, chunks: readonly RepublishableChunk[]): Promise<PublishedChunk[]>;
  /** Arms the next run. Idempotent per (campaignId, epoch, run). Resolves with the message ID. */
  rearm(campaignId: string, epoch: number, run: number): Promise<string>;
}

export interface WatchdogDeps {
  db: Database;
  /** For PLANNED chunks, through the shared publishPlannedChunks path. */
  publisher: ChunkPublisher;
  queue: WatchdogQueue;
  /**
   * Liveness record for the hourly sweep (./watchdog-sweep.ts). Optional so a
   * caller that does not care (most tests) need not supply one.
   */
  heartbeat?: WatchdogHeartbeat;
  /** Epoch ms, for the heartbeat. Injected for tests. */
  now?: () => number;
}

/** Chunk states that still have work ahead of them. None left means the campaign is finished. */
const OPEN_CHUNKS = ["PLANNED", "QUEUED", "SENDING", "RETRY", "HELD"] as const satisfies readonly ChunkStatus[];
const OPEN_CHUNKS_SQL = sql.raw(`(${OPEN_CHUNKS.map((s) => `'${s}'`).join(", ")})`);

/** Recipient states that count as accepted by Resend, as campaigns.sent_count defines it. */
const ACCEPTED_RECIPIENTS = sql.raw(`('SENT', 'DELIVERED', 'BOUNCED', 'COMPLAINED')`);

/** Chunks per republish call and per bookkeeping update, as in publishPlannedChunks. */
const REPUBLISH_PAGE_SIZE = 100;

const STALE_INTERVAL = sql.raw(`interval '${WATCHDOG_CONFIG.STALE_CHUNK_SECONDS} seconds'`);
const AMBIGUITY_INTERVAL = sql.raw(`interval '${WATCHDOG_CONFIG.AMBIGUITY_WINDOW_HOURS} hours'`);

export interface WatchdogSummary {
  escalated: number;
  replanned: number;
  leasesRecovered: number;
  republished: number;
  published: number;
}

export async function runWatchdog(input: WatchdogInput, deps: WatchdogDeps, log: Logger): Promise<JobOutcome> {
  const { db } = deps;
  const { campaignId, epoch } = input;

  const [campaign] = await db
    .select({ status: campaigns.status, epoch: campaigns.epoch })
    .from(campaigns)
    .where(eq(campaigns.id, campaignId))
    .limit(1);

  // Every stop below ends the chain: 200, and no re-arm.
  if (!campaign) {
    log.warn("watchdog: campaign not found; stopping");
    return committed({ stopped: "CAMPAIGN_NOT_FOUND" });
  }
  if (campaign.epoch !== epoch) {
    // Resume / retry-failed armed a newer chain; this one retires.
    log.info({ campaignEpoch: campaign.epoch }, "watchdog: superseded by a newer epoch; stopping");
    return committed({ stopped: "SUPERSEDED", campaignEpoch: campaign.epoch });
  }
  if (campaign.status !== "SENDING") {
    // Paused: resume arms a new chain. Cancelled / completed: nothing left to watch.
    log.info({ status: campaign.status }, "watchdog: campaign is not SENDING; stopping");
    return committed({ stopped: "NOT_SENDING", status: campaign.status });
  }

  // Beat before the work, so a run that is slow or fails part-way still
  // counts as a live chain. Best effort: a Redis outage must not stop recovery;
  // the worst case is the sweep re-arming a run QStash then dedups.
  if (deps.heartbeat) {
    try {
      await deps.heartbeat.beat(campaignId, { epoch, run: input.run, at: (deps.now ?? Date.now)() });
    } catch (err) {
      log.warn({ err }, "watchdog: heartbeat write failed; continuing");
    }
  }

  const summary: WatchdogSummary = { escalated: 0, replanned: 0, leasesRecovered: 0, republished: 0, published: 0 };

  // 1. Escalate first, so nothing below can republish a chunk past the window.
  const escalated = await escalateAmbiguousChunks(db, campaignId);
  summary.escalated = escalated.length;
  if (escalated.length > 0) {
    log.error(
      { event: "chunk.needs_review", chunkIds: escalated, windowHours: WATCHDOG_CONFIG.AMBIGUITY_WINDOW_HOURS },
      "watchdog: chunks unresolved past the ambiguity window; NEEDS_REVIEW, reconcile against Resend logs"
    );
  }

  // 2. HELD chunks in a SENDING campaign.
  summary.replanned = await replanHeldChunks(db, campaignId, epoch);
  if (summary.replanned > 0) {
    log.warn({ replanned: summary.replanned }, "watchdog: HELD chunks in a SENDING campaign re-planned");
  }

  // 3. Dead handlers and lost messages.
  const recovered = await recoverExpiredLeases(db, campaignId);
  summary.leasesRecovered = recovered.length;
  if (recovered.length > 0) {
    log.warn({ chunkIds: recovered.map((c) => c.id) }, "watchdog: expired leases reset to RETRY");
  }
  const stale = await findStaleChunks(db, campaignId);
  const toRepublish = dedupeById([...recovered, ...stale]);
  if (toRepublish.length > 0) {
    try {
      summary.republished = await republish(db, deps.queue, campaignId, toRepublish);
      log.info({ republished: summary.republished, stale: stale.length }, "watchdog: chunks republished");
    } catch (err) {
      // They stay QUEUED / RETRY, so the next run finds them again.
      log.error({ err, chunks: toRepublish.length }, "watchdog: republish failed; next run retries");
    }
  }

  // 4. PLANNED chunks. publishPlannedChunks re-checks SENDING per page.
  try {
    summary.published = (await publishPlannedChunks(campaignId, deps, log)).publishedChunks;
  } catch (err) {
    // DispatchIncompleteError: what did not publish stays PLANNED for the next run.
    log.error({ err }, "watchdog: publishing PLANNED chunks failed; next run retries");
  }

  // 5. Counters and completion.
  const final = await reconcileAndFinish(db, campaignId, epoch);
  if (final.kind === "left-sending") {
    log.info({ status: final.status }, "watchdog: campaign left SENDING during the run; stopping");
    return committed({ ...summary, stopped: "NOT_SENDING", status: final.status });
  }
  if (final.kind === "finished") {
    log.info(
      { event: "campaign.completed", status: final.status, sentCount: final.sentCount, failedCount: final.failedCount },
      "watchdog: every chunk is terminal; campaign finished"
    );
    return committed({ ...summary, completed: final.status });
  }

  const nextRun = input.run + 1;
  try {
    await deps.queue.rearm(campaignId, epoch, nextRun);
  } catch (err) {
    // Without a next run nothing watches this campaign until the safety net.
    // 503 makes QStash retry this run, which repeats the idempotent steps above
    // and re-arms with the same dedup ID.
    log.error({ err, nextRun }, "watchdog: could not arm the next run");
    return providerUnavailable(undefined, "WATCHDOG_REARM_FAILED");
  }

  log.info({ ...summary, nextRun, openChunks: final.openChunks }, "watchdog: run complete; next run armed");
  return committed({ ...summary, nextRun, openChunks: final.openChunks });
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

/**
 * Step 1 (DISPATCH_FLOW s4). Every unfinished chunk first attempted more than
 * AMBIGUITY_WINDOW_HOURS ago, except one inside a live lease: that handler is
 * mid-send and its commit records what Resend accepted.
 */
async function escalateAmbiguousChunks(db: Database, campaignId: string): Promise<string[]> {
  const message =
    `Unresolved ${WATCHDOG_CONFIG.AMBIGUITY_WINDOW_HOURS}h after its first attempt. Resend's idempotency key ` +
    `expires at 24h, so it is not retried automatically: reconcile against Resend logs (tags campaign_id, chunk_id).`;

  const rows = await db.execute<{ id: string }>(sql`
    update dispatch_chunks
    set status = 'NEEDS_REVIEW',
        lease_until = null,
        next_attempt_at = null,
        last_error = ${message} || coalesce(' Last error: ' || last_error, ''),
        updated_at = now()
    where campaign_id = ${campaignId}
      and first_attempt_at < now() - ${AMBIGUITY_INTERVAL}
      and (
        status in ('PLANNED', 'QUEUED', 'RETRY', 'HELD')
        or (status = 'SENDING' and lease_until < now())
      )
    returning id
  `);
  return rows.map((r) => r.id);
}

/**
 * Step 2. Resume resets HELD chunks inside its own transaction, so after it
 * commits none should exist while the campaign is SENDING. One still can: a
 * delivery that read PAUSED before the resume committed parks its chunk HELD
 * after it. Nothing would ever republish it, so it is re-planned here at the
 * current epoch, as resume would have done. Campaign row locked first, the
 * lock order every control path uses, so a concurrent pause cannot interleave.
 */
async function replanHeldChunks(db: Database, campaignId: string, epoch: number): Promise<number> {
  const [held] = await db
    .select({ id: dispatchChunks.id })
    .from(dispatchChunks)
    .where(and(eq(dispatchChunks.campaignId, campaignId), eq(dispatchChunks.status, "HELD")))
    .limit(1);
  if (!held) return 0;

  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ status: campaigns.status, epoch: campaigns.epoch })
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .for("update");
    if (locked?.status !== "SENDING" || locked.epoch !== epoch) return 0;

    const reset = await tx
      .update(dispatchChunks)
      .set({ status: "PLANNED", epoch, qstashMessageId: null, leaseUntil: null, updatedAt: sql`now()` })
      .where(and(eq(dispatchChunks.campaignId, campaignId), eq(dispatchChunks.status, "HELD")))
      .returning({ id: dispatchChunks.id });
    return reset.length;
  });
}

/**
 * Step 3a. The lease (120s) outlasts QStash's HTTP timeout (60s), so an
 * expired lease means the handler is gone without recording an outcome. RETRY
 * is the state send-chunk itself leaves after a transient failure, and the one
 * the lease claim accepts. Guarded on the expiry, so a chunk claimed again in
 * the meantime is left alone.
 */
async function recoverExpiredLeases(db: Database, campaignId: string): Promise<RepublishableChunk[]> {
  return db
    .update(dispatchChunks)
    .set({
      status: "RETRY",
      leaseUntil: null,
      lastError: "Lease expired: the handler stopped before recording an outcome",
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(dispatchChunks.campaignId, campaignId),
        eq(dispatchChunks.status, "SENDING"),
        lt(dispatchChunks.leaseUntil, sql`now()`)
      )
    )
    .returning({ id: dispatchChunks.id, epoch: dispatchChunks.epoch, attempt: dispatchChunks.attemptCount });
}

/**
 * Step 3b. QUEUED / RETRY chunks nothing has touched for STALE_CHUNK_SECONDS:
 * their message was lost, or QStash gave up on it and the failure callback did
 * not settle the chunk. Without this a never-attempted chunk (no
 * first_attempt_at, so never escalated) would keep the campaign SENDING forever.
 */
async function findStaleChunks(db: Database, campaignId: string): Promise<RepublishableChunk[]> {
  return db
    .select({ id: dispatchChunks.id, epoch: dispatchChunks.epoch, attempt: dispatchChunks.attemptCount })
    .from(dispatchChunks)
    .where(
      and(
        eq(dispatchChunks.campaignId, campaignId),
        inArray(dispatchChunks.status, ["QUEUED", "RETRY"]),
        lt(dispatchChunks.updatedAt, sql`now() - ${STALE_INTERVAL}`)
      )
    )
    .orderBy(asc(dispatchChunks.chunkIndex));
}

/**
 * Publishes page by page, recording each page before the next, like
 * publishPlannedChunks. updated_at moves with the new message ID, which
 * restarts the stale clock; status and epoch guards skip a chunk a send-chunk
 * claimed, or a control action re-planned, in the meantime.
 */
async function republish(
  db: Database,
  queue: WatchdogQueue,
  campaignId: string,
  chunks: readonly RepublishableChunk[]
): Promise<number> {
  let recorded = 0;
  for (let start = 0; start < chunks.length; start += REPUBLISH_PAGE_SIZE) {
    const page = chunks.slice(start, start + REPUBLISH_PAGE_SIZE);
    const results = await queue.republishChunks(campaignId, page);

    const messageIds = new Map(results.map((r) => [r.chunkId, r.messageId]));
    const rows = page.flatMap((c) => {
      const mid = messageIds.get(c.id);
      return mid ? [{ id: c.id, epoch: c.epoch, mid }] : [];
    });
    if (rows.length === 0) continue;

    const updated = await db.execute(sql`
      update dispatch_chunks as d
      set qstash_message_id = v.mid, updated_at = now()
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as v(id uuid, epoch int, mid text)
      where d.id = v.id
        and d.epoch = v.epoch
        and d.campaign_id = ${campaignId}
        and d.status in ('QUEUED', 'RETRY')
      returning d.id
    `);
    recorded += updated.length;
  }
  return recorded;
}

type FinishResult =
  | { kind: "left-sending"; status: CampaignStatus | null }
  | { kind: "open"; openChunks: number }
  | { kind: "finished"; status: "COMPLETED" | "COMPLETED_WITH_ERRORS"; sentCount: number; failedCount: number };

/**
 * Step 5. Under the campaign row lock, which send-chunk's commit also takes
 * first: once this transaction holds it, every commit has either finished (and
 * is visible to the counts below, each statement seeing a fresh snapshot) or
 * not started. So the counters written here are exact, and they also repair
 * the drift send-chunk leaves when a webhook moved a recipient before the
 * commit did (see commitChunk).
 */
async function reconcileAndFinish(db: Database, campaignId: string, epoch: number): Promise<FinishResult> {
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({
        status: campaigns.status,
        epoch: campaigns.epoch,
        sentCount: campaigns.sentCount,
        failedCount: campaigns.failedCount,
      })
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .for("update");
    if (!locked || locked.status !== "SENDING" || locked.epoch !== epoch) {
      return { kind: "left-sending", status: locked?.status ?? null };
    }

    const [counts] = await tx.execute<{ sent: number; failed: number; open: number; troubled: number }>(sql`
      select
        (select count(*) from campaign_recipients
          where campaign_id = ${campaignId} and status in ${ACCEPTED_RECIPIENTS})::int as sent,
        (select count(*) from campaign_recipients
          where campaign_id = ${campaignId} and status = 'FAILED')::int as failed,
        (select count(*) from dispatch_chunks
          where campaign_id = ${campaignId} and status in ${OPEN_CHUNKS_SQL})::int as open,
        (select count(*) from dispatch_chunks
          where campaign_id = ${campaignId} and status in ('FAILED', 'NEEDS_REVIEW'))::int as troubled
    `);
    const { sent, failed, open, troubled } = counts!;

    const finished = open === 0;
    const status = !finished ? "SENDING" : troubled > 0 || failed > 0 ? "COMPLETED_WITH_ERRORS" : "COMPLETED";

    // Skip the write when nothing changed, so updated_at means something.
    if (finished || sent !== locked.sentCount || failed !== locked.failedCount) {
      await tx
        .update(campaigns)
        .set({ status, sentCount: sent, failedCount: failed, updatedAt: sql`now()` })
        .where(eq(campaigns.id, campaignId));
    }

    if (!finished) return { kind: "open", openChunks: open };
    return { kind: "finished", status: status as "COMPLETED" | "COMPLETED_WITH_ERRORS", sentCount: sent, failedCount: failed };
  });
}

function dedupeById(chunks: RepublishableChunk[]): RepublishableChunk[] {
  const seen = new Map<string, RepublishableChunk>();
  for (const c of chunks) if (!seen.has(c.id)) seen.set(c.id, c);
  return [...seen.values()];
}
