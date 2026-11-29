import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { campaigns, dispatchChunks } from "../../db/schema.js";
import { PublicError } from "../../lib/errors.js";
import type { ControlDeps, PublishedChunk } from "./ports.js";
import { countChunks, type CampaignStatus } from "./queries.js";

/**
 * The single path by which chunks reach QStash (dispatch, its retry, and later
 * resume / retry-failed). It publishes only PLANNED chunks and records each
 * page before fetching the next, so whatever happens part-way, every chunk is
 * either QUEUED with its message ID or still PLANNED, and calling it again
 * publishes exactly the remainder (PRD v2 s3.2 step 4).
 *
 * Never called inside a transaction: QStash I/O must not hold row locks, and
 * Postgres must already be committed when a message can be delivered.
 */

/** Chunks per publisher call and per bookkeeping update. Bounds what one failure can leave ambiguous. */
export const PUBLISH_PAGE_SIZE = 100;

export interface PublishOutcome {
  /** Chunks this call moved from PLANNED to QUEUED. */
  publishedChunks: number;
  /**
   * Set when publishing stopped because the campaign left SENDING mid-way
   * (paused or cancelled concurrently). The unpublished chunks stay PLANNED;
   * resume republishes them, cancel cancels them.
   */
  haltedAtStatus: CampaignStatus | null;
}

export class DispatchIncompleteError extends PublicError {
  constructor(details: { publishedChunks: number; remainingChunks: number }, cause: unknown) {
    super({
      status: 503,
      code: "PROVIDER_UNAVAILABLE",
      // Shared by dispatch, resume and retry-failed; repeating whichever was
      // called publishes exactly the remainder.
      message: "Dispatch incomplete: the queue did not accept every chunk. Retry to publish the rest.",
      details: { reason: "DISPATCH_INCOMPLETE", ...details },
      // Anticipated outage, not a bug: keep the details (the dashboard's
      // "Retry dispatch" prompt needs them) even in production.
      expected: true,
      cause,
    });
  }
}

export async function publishPlannedChunks(
  campaignId: string,
  deps: Pick<ControlDeps, "db" | "publisher">,
  log: Logger
): Promise<PublishOutcome> {
  const { db, publisher } = deps;
  let publishedChunks = 0;
  // Keyset pagination: chunk_index strictly increases, so the loop terminates
  // even if a page's bookkeeping update matches nothing (a concurrent caller
  // recorded it first).
  let afterIndex = -1;

  for (;;) {
    const page = await db
      .select({ id: dispatchChunks.id, epoch: dispatchChunks.epoch, chunkIndex: dispatchChunks.chunkIndex })
      .from(dispatchChunks)
      .where(
        and(
          eq(dispatchChunks.campaignId, campaignId),
          eq(dispatchChunks.status, "PLANNED"),
          gt(dispatchChunks.chunkIndex, afterIndex)
        )
      )
      .orderBy(asc(dispatchChunks.chunkIndex))
      .limit(PUBLISH_PAGE_SIZE);

    if (page.length === 0) return { publishedChunks, haltedAtStatus: null };

    // Re-checked per page: a pause or cancel landing mid-publish must stop
    // further messages, not just be caught later by the send-chunk gate.
    const [campaign] = await db
      .select({ status: campaigns.status })
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .limit(1);
    if (campaign?.status !== "SENDING") {
      log.info({ status: campaign?.status ?? null, publishedChunks }, "Publishing halted: campaign is no longer SENDING");
      return { publishedChunks, haltedAtStatus: campaign?.status ?? null };
    }

    const incomplete = async (err: unknown): Promise<never> => {
      const remainingChunks = await countChunks(db, campaignId, "PLANNED");
      log.error({ err, publishedChunks, remainingChunks }, "Chunk publish failed; unpublished chunks remain PLANNED");
      throw new DispatchIncompleteError({ publishedChunks, remainingChunks }, err);
    };

    let results: PublishedChunk[];
    try {
      results = await publisher.publishCampaignChunks(
        campaignId,
        page.map(({ id, epoch }) => ({ id, epoch }))
      );
    } catch (err) {
      return incomplete(err);
    }

    const messageIds = new Map(results.map((r) => [r.chunkId, r.messageId]));
    const rows = page.flatMap((chunk) => {
      const messageId = messageIds.get(chunk.id);
      return messageId ? [{ id: chunk.id, epoch: chunk.epoch, mid: messageId }] : [];
    });

    if (rows.length > 0) {
      // One statement per page. The epoch match means a message published for
      // an older epoch is never recorded against a chunk that was re-planned
      // in the meantime; status = 'PLANNED' makes a concurrent duplicate
      // publish record exactly once.
      const updated = await db.execute(sql`
        update dispatch_chunks as d
        set status = 'QUEUED', qstash_message_id = v.mid, updated_at = now()
        from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as v(id uuid, epoch int, mid text)
        where d.id = v.id
          and d.epoch = v.epoch
          and d.campaign_id = ${campaignId}
          and d.status = 'PLANNED'
        returning d.id
      `);
      publishedChunks += updated.length;
    }

    // The port promises one result per chunk. A chunk without a message ID
    // stays PLANNED; reporting success would hide it from the caller, so it is
    // the same "incomplete" outcome as a failed publish, after what did come
    // back has been recorded.
    if (rows.length < page.length) {
      return incomplete(new Error(`Publisher returned message IDs for ${rows.length} of ${page.length} chunks`));
    }

    afterIndex = page[page.length - 1]!.chunkIndex;
  }
}

export interface ArmAndPublishOutcome extends PublishOutcome {
  /** False when the watchdog could not be armed; the hourly safety-net schedule covers the campaign. */
  watchdogArmed: boolean;
}

/**
 * The post-commit step of dispatch, resume and retry-failed: arm the watchdog
 * at `epoch`, then publish. Watchdog first (PRD v2 s3.2 sequence), so a
 * publish that fails part-way already has something to republish what stayed
 * PLANNED. A watchdog failure is not fatal: the chunks still go out.
 */
export async function armWatchdogAndPublish(
  campaignId: string,
  epoch: number,
  deps: Pick<ControlDeps, "db" | "publisher" | "watchdog">,
  log: Logger
): Promise<ArmAndPublishOutcome> {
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
