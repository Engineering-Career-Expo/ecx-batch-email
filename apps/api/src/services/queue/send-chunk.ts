import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { DISPATCH_STATUS_CODES, LEASE_CONFIG, RETRY_POLICY } from "../../config/constants.js";
import { campaigns, dispatchChunks, templateVersions, tracks } from "../../db/schema.js";
import {
  campaignHalted,
  committed,
  leaseHeld,
  nonRetryable,
  providerUnavailable,
  rateLimited,
  type JobOutcome,
} from "../../lib/job-outcome.js";
import type { Database } from "../campaigns/ports.js";
import type { ChunkStatus } from "../campaigns/queries.js";
import type { BatchEmailSender, ResendBatchEmailItem } from "../email/types.js";
import { resolveSender, type SenderDefaults } from "../email/sender.js";
import { chunkIdempotencyKey } from "../email/batch-adapter.js";
import { freezeSendSet, type FrozenRecipient } from "../ingestion/suppression-guard.js";
import { renderChunk } from "../templates/index.js";
import type { RecipientData } from "../templates/types.js";
import { createUnsubscribeUrlBuilder } from "../templates/unsubscribe.js";
import { bisectRejectedBatch, type BisectionStop } from "./bisect.js";
import {
  AMBIGUITY_WINDOW_MESSAGE,
  appendAttempt,
  claimChunkLease,
  escalatePastWindow,
  type AttemptLogEntry,
  type ClaimedChunk,
} from "./chunk-lease.js";

/**
 * POST /internal/jobs/send-chunk: one QStash delivery = one chunk of up to 100
 * recipients = one Resend batch call. The contract is DISPATCH_FLOW s3.
 *
 * Returns a JobOutcome and never touches HTTP; api/routes/internal/job-route.ts
 * turns the outcome into the status QStash reads. Anything thrown is a
 * surprise and becomes a retryable 500.
 *
 * Duplicate deliveries are expected. What makes them safe, in order:
 *   - the lease claim, so only one invocation sends at a time (s4 layer 2);
 *   - the frozen send set and a render clock pinned to first_attempt_at, so a
 *     retry sends a byte-identical payload (layer 3);
 *   - the stored Resend Idempotency-Key, so Resend replays rather than resends
 *     a batch it already accepted (layer 4);
 *   - a forward-only commit, so recording the same send twice, or after a
 *     webhook got there first, changes nothing.
 */

export interface SendChunkInput {
  campaignId: string;
  chunkId: string;
}

export interface SendChunkDeps {
  db: Database;
  sender: BatchEmailSender;
  /**
   * DEFAULT_SENDER_NAME / DEFAULT_SENDER_EMAIL. Used only where the campaign
   * leaves its own from_name / from_email NULL (services/email/sender.ts).
   */
  senderDefaults: SenderDefaults;
  /** Public origin the unsubscribe links point at (APP_BASE_URL). */
  appBaseUrl: string;
  /** Epoch ms. Injected for tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Chunk states nothing more happens to; a delivery for one is a duplicate. */
const FINISHED_CHUNKS = new Set<ChunkStatus>(["SENT", "CANCELLED", "FAILED", "NEEDS_REVIEW"]);

/** Recipient states the commit may move on from. Anything else is further along already. */
const UNSENT_RECIPIENTS = sql.raw(`('PENDING', 'CANCELLED')`);

export async function sendChunk(input: SendChunkInput, deps: SendChunkDeps, log: Logger): Promise<JobOutcome> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const { db } = deps;

  // Step 2: load.
  const context = await loadContext(db, input.chunkId);
  if (!context || context.campaignId !== input.campaignId) {
    // A forged or stale message: no retry can make this chunk exist.
    log.warn({ found: Boolean(context) }, "send-chunk: chunk not found for this campaign");
    return nonRetryable("CHUNK_NOT_FOUND");
  }

  // Step 4, first: a finished chunk stays finished whatever the campaign is doing.
  if (FINISHED_CHUNKS.has(context.chunkStatus)) {
    log.info({ chunkStatus: context.chunkStatus }, "send-chunk: duplicate delivery for a finished chunk");
    return committed({ duplicate: true, chunkStatus: context.chunkStatus });
  }

  // Step 3: campaign state gate.
  switch (context.campaignStatus) {
    case "SENDING":
      break;
    case "CANCELLED":
      await haltChunk(db, input.chunkId, "CANCELLED");
      log.info("send-chunk: campaign cancelled; chunk cancelled");
      return campaignHalted("CANCELLED", "Campaign is CANCELLED");
    case "PAUSED":
    case "PAUSED_ERROR":
      await haltChunk(db, input.chunkId, "HELD");
      log.info({ campaignStatus: context.campaignStatus }, "send-chunk: campaign paused; chunk held");
      return campaignHalted("HELD", `Campaign is ${context.campaignStatus}`);
    default:
      // DRAFT / COMPLETED*: no publish path leaves an unfinished chunk here.
      log.error({ campaignStatus: context.campaignStatus }, "send-chunk: delivery for a campaign that is not sending");
      return nonRetryable(`CAMPAIGN_NOT_SENDING: ${context.campaignStatus}`);
  }

  // Step 5: lease.
  const claimed = await claimChunkLease(db, input.chunkId);
  if (!claimed) {
    // Refused because the chunk is past the ambiguity window (s4): it must not
    // reach Resend again. 489 stops QStash; the failure callback finds the
    // chunk already NEEDS_REVIEW and leaves it.
    if (await escalatePastWindow(db, input.chunkId)) {
      log.error({ event: "chunk.needs_review" }, "send-chunk: past the ambiguity window; NEEDS_REVIEW, not sent");
      return nonRetryable("NEEDS_REVIEW", AMBIGUITY_WINDOW_MESSAGE);
    }
    const status = await chunkStatus(db, input.chunkId);
    if (status && FINISHED_CHUNKS.has(status)) return committed({ duplicate: true, chunkStatus: status });
    log.info({ chunkStatus: status }, "send-chunk: lease held elsewhere or chunk not claimable");
    return leaseHeld(LEASE_CONFIG.CHUNK_RETRY_AFTER_SECONDS);
  }
  const attempt = new Attempt(db, claimed, startedAt, now);
  log.info({ attempt: claimed.attemptCount }, "send-chunk: lease claimed");

  // Step 6: freeze the send set (first attempt) or reuse it (every retry).
  const frozen = await freezeSendSet(input.chunkId, db);
  if (frozen.suppressedRecipientIds.length > 0) {
    log.info({ suppressed: frozen.suppressedRecipientIds.length }, "send-chunk: suppressed at send time");
  }
  if (frozen.eligibleRecipients.length === 0) {
    const result = await commitChunk(db, input, { sent: [], failed: [] }, attempt.entry("committed", 200, null), null);
    return committed({ sent: 0, failed: 0, suppressed: frozen.suppressedRecipientIds.length, chunkCommitted: result.chunkCommitted });
  }

  // Step 7: render.
  const sender = resolveSender(context, context.trackReplyTo, deps.senderDefaults);
  let emails: ResendBatchEmailItem[];
  try {
    emails = renderChunk(
      { id: context.templateVersionId, subject: context.subject, compiledHtml: context.compiledHtml },
      frozen.eligibleRecipients.map(toRecipientData),
      {
        campaignId: input.campaignId,
        from: sender.from,
        replyTo: sender.replyTo,
        brand: { trackName: context.trackName, primaryColor: context.brandPrimaryColor, logoUrl: context.logoUrl },
        unsubscribeUrl: createUnsubscribeUrlBuilder(input.campaignId, deps.appBaseUrl),
        now: claimed.firstAttemptAt,
      }
    );
  } catch (err) {
    // The same template fails the same way on every retry.
    const message = `Template render failed: ${err instanceof Error ? err.message : String(err)}`;
    log.error({ err }, "send-chunk: render failed");
    await attempt.finish("FAILED", attempt.entry("non-retryable", DISPATCH_STATUS_CODES.NON_RETRYABLE, null, { error: message }), {
      lastError: message,
    });
    return nonRetryable("TEMPLATE_RENDER_FAILED", message);
  }

  // Step 8: send.
  const result = await deps.sender.sendBatch(emails, claimed.idempotencyKey);
  const recipientIds = frozen.eligibleRecipients.map((r) => r.id);

  // Step 9 / 10.
  if (result.kind === "sent") {
    const sent = recipientIds.map((recipientId, i) => ({ recipientId, messageId: result.messageIds[i]! }));
    const outcome = await commitChunk(db, input, { sent, failed: [] }, attempt.entry("committed", 200, 200), {
      messageIds: sent,
    });
    log.info({ ...outcome }, "send-chunk: committed");
    return committed({ sent: sent.length, failed: 0, ...outcome });
  }

  if (result.kind !== "rejected") return attempt.stop(result, 0, log);

  // Step 10, 400/413/422: isolate the email Resend will not take (s5).
  log.warn({ providerStatus: result.status, message: result.message }, "send-chunk: batch rejected; bisecting");
  const bisection = await bisectRejectedBatch(emails, result, deps.sender, {
    keyFor: (path) => chunkIdempotencyKey(input.campaignId, input.chunkId, path),
    deadlineMs: startedAt + RETRY_POLICY.SEND_CHUNK_BUDGET_MS,
    now,
    sleep: deps.sleep,
  });

  if (bisection.kind === "aborted") {
    log.warn(
      { cause: bisection.cause.kind, budgetExhausted: bisection.budgetExhausted, calls: bisection.calls },
      "send-chunk: bisection stopped before resolving every email"
    );
    return attempt.stop(bisection.cause, bisection.depth, log);
  }

  const rejectedIndexes = new Set(bisection.rejected.map((r) => r.index));
  const sent = recipientIds.flatMap((recipientId, i) =>
    rejectedIndexes.has(i) ? [] : [{ recipientId, messageId: bisection.messageIds[i]! }]
  );
  const failed = bisection.rejected.map((r) => ({ recipientId: recipientIds[r.index]!, errorCode: r.reason }));

  const outcome = await commitChunk(
    db,
    input,
    { sent, failed },
    attempt.entry("committed", 200, result.status, { bisectDepth: bisection.depth }),
    {
      messageIds: sent,
      bisection: {
        calls: bisection.calls,
        depth: bisection.depth,
        rejected: bisection.rejected.map((r) => ({
          recipientId: recipientIds[r.index],
          status: r.status,
          reason: r.reason,
          message: r.message,
        })),
      },
    }
  );
  log.warn({ ...outcome, calls: bisection.calls, depth: bisection.depth }, "send-chunk: committed after bisection");
  return committed({ sent: sent.length, failed: failed.length, bisected: true, ...outcome });
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

async function loadContext(db: Database, chunkId: string) {
  const [row] = await db
    .select({
      campaignId: dispatchChunks.campaignId,
      chunkStatus: dispatchChunks.status,
      campaignStatus: campaigns.status,
      templateVersionId: templateVersions.id,
      subject: templateVersions.subject,
      compiledHtml: templateVersions.compiledHtml,
      trackName: tracks.name,
      brandPrimaryColor: tracks.brandPrimaryColor,
      logoUrl: tracks.logoUrl,
      fromName: campaigns.fromName,
      fromEmail: campaigns.fromEmail,
      replyToEmail: campaigns.replyToEmail,
      trackReplyTo: tracks.defaultReplyTo,
    })
    .from(dispatchChunks)
    .innerJoin(campaigns, eq(campaigns.id, dispatchChunks.campaignId))
    .innerJoin(templateVersions, eq(templateVersions.id, campaigns.templateVersionId))
    .leftJoin(tracks, eq(tracks.id, campaigns.trackId))
    .where(eq(dispatchChunks.id, chunkId))
    .limit(1);
  return row ?? null;
}

async function chunkStatus(db: Database, chunkId: string): Promise<ChunkStatus | null> {
  const [row] = await db
    .select({ status: dispatchChunks.status })
    .from(dispatchChunks)
    .where(eq(dispatchChunks.id, chunkId))
    .limit(1);
  return row?.status ?? null;
}

function toRecipientData(recipient: FrozenRecipient): RecipientData {
  const merge = recipient.mergeData;
  return {
    id: recipient.id,
    email: recipient.email,
    fullName: recipient.recipientName,
    mergeData: merge !== null && typeof merge === "object" && !Array.isArray(merge) ? (merge as Record<string, unknown>) : {},
  };
}

/**
 * Step 3. Only a chunk nobody is executing moves: the same set Cancel takes
 * (DISPATCH_FLOW s6.3). A chunk inside a live lease belongs to the invocation
 * holding it, which finishes and commits what it sent.
 */
async function haltChunk(db: Database, chunkId: string, to: "HELD" | "CANCELLED"): Promise<void> {
  await db
    .update(dispatchChunks)
    .set({ status: to, leaseUntil: null, updatedAt: sql`now()` })
    .where(
      and(
        eq(dispatchChunks.id, chunkId),
        or(
          inArray(dispatchChunks.status, ["PLANNED", "QUEUED", "RETRY", "HELD"]),
          and(eq(dispatchChunks.status, "SENDING"), lt(dispatchChunks.leaseUntil, sql`now()`))
        )
      )
    );
}

// ---------------------------------------------------------------------------
// Attempt bookkeeping
// ---------------------------------------------------------------------------

class Attempt {
  constructor(
    private readonly db: Database,
    private readonly claimed: ClaimedChunk,
    private readonly startedAt: number,
    private readonly now: () => number
  ) {}

  entry(
    outcome: string,
    returnedStatus: number,
    providerStatus: number | null,
    extra: { error?: string; bisectDepth?: number } = {}
  ): AttemptLogEntry[] {
    return appendAttempt(this.claimed.attemptLog, {
      n: this.claimed.attemptCount,
      at: new Date(this.now()).toISOString(),
      outcome,
      provider_status: providerStatus,
      returned_status: returnedStatus,
      duration_ms: Math.max(0, this.now() - this.startedAt),
      bisect_depth: extra.bisectDepth ?? 0,
      error: extra.error ?? null,
    });
  }

  /**
   * Releases the lease with the chunk in `status`. Guarded on SENDING: if the
   * lease was lost (this invocation outlived it) the newer holder's state wins.
   */
  async finish(
    status: "RETRY" | "HELD" | "FAILED" | "NEEDS_REVIEW",
    attemptLog: AttemptLogEntry[],
    fields: { lastError?: string; lastProviderStatus?: number | null; nextAttemptAt?: Date } = {}
  ): Promise<void> {
    await this.db
      .update(dispatchChunks)
      .set({
        status,
        leaseUntil: null,
        attemptLog,
        lastError: fields.lastError ?? null,
        lastProviderStatus: fields.lastProviderStatus ?? null,
        nextAttemptAt: fields.nextAttemptAt ?? null,
        updatedAt: sql`now()`,
      })
      .where(and(eq(dispatchChunks.id, this.claimed.id), eq(dispatchChunks.status, "SENDING")));
  }

  /** Step 10 for every result that sends nothing: record it and tell QStash what to do. */
  async stop(result: BisectionStop, bisectDepth: number, log: Logger): Promise<JobOutcome> {
    const providerStatus = result.kind === "rate-limited" ? 429 : result.status;
    const message = result.kind === "rate-limited" ? "Resend rate limit" : result.message;

    switch (result.kind) {
      case "rate-limited": {
        const retryAfterMs = result.retryAfterSeconds * 1000;
        await this.finish(
          "RETRY",
          this.entry("rate-limited", DISPATCH_STATUS_CODES.RATE_LIMITED, 429, { error: message, bisectDepth }),
          { lastError: message, lastProviderStatus: 429, nextAttemptAt: new Date(this.now() + retryAfterMs) }
        );
        log.warn({ retryAfterSeconds: result.retryAfterSeconds }, "send-chunk: rate limited; chunk RETRY");
        return rateLimited(result.retryAfterSeconds);
      }
      case "unavailable":
        await this.finish(
          "RETRY",
          this.entry("provider-unavailable", DISPATCH_STATUS_CODES.PROVIDER_UNAVAILABLE, providerStatus, {
            error: message,
            bisectDepth,
          }),
          { lastError: message, lastProviderStatus: providerStatus }
        );
        log.warn({ providerStatus, message }, "send-chunk: provider unavailable; chunk RETRY");
        return providerUnavailable(providerStatus ?? undefined, message);
      case "unauthorized":
        await this.pauseCampaign(
          this.entry("campaign-halted", DISPATCH_STATUS_CODES.PAUSED_OR_CANCELLED_ACK, providerStatus, {
            error: message,
            bisectDepth,
          }),
          message,
          result.status
        );
        log.error({ providerStatus, message }, "send-chunk: Resend refused our credentials; campaign PAUSED_ERROR");
        return campaignHalted("HELD", `Resend ${providerStatus}: ${message}`);
      case "needs-review":
        await this.finish(
          "NEEDS_REVIEW",
          this.entry("non-retryable", DISPATCH_STATUS_CODES.NON_RETRYABLE, providerStatus, { error: message, bisectDepth }),
          { lastError: message, lastProviderStatus: providerStatus }
        );
        log.error({ providerStatus, message }, "send-chunk: needs operator review");
        return nonRetryable("NEEDS_REVIEW", message);
      default: {
        const unhandled: never = result;
        throw new Error(`Unmapped batch result: ${JSON.stringify(unhandled)}`);
      }
    }
  }

  /**
   * 401/403 is systemic (bad key, unverified domain): every other chunk would
   * fail the same way, so the campaign stops instead of burning retries.
   * Campaign row first, then the chunk: Cancel's lock order.
   *
   * last_error is what the dashboard shows as the reason. Only the chunk that
   * moves the campaign out of SENDING writes it, so a second chunk failing
   * the same way does not overwrite the first reason.
   */
  private async pauseCampaign(attemptLog: AttemptLogEntry[], message: string, providerStatus: number): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(campaigns)
        .set({ status: "PAUSED_ERROR", lastError: `Resend ${providerStatus}: ${message}`, updatedAt: sql`now()` })
        .where(and(eq(campaigns.id, this.claimed.campaignId), eq(campaigns.status, "SENDING")));
      await tx
        .update(dispatchChunks)
        .set({
          status: "HELD",
          leaseUntil: null,
          attemptLog,
          lastError: message,
          lastProviderStatus: providerStatus,
          updatedAt: sql`now()`,
        })
        .where(and(eq(dispatchChunks.id, this.claimed.id), eq(dispatchChunks.status, "SENDING")));
    });
  }
}

// ---------------------------------------------------------------------------
// Step 9: commit
// ---------------------------------------------------------------------------

interface CommitRows {
  sent: { recipientId: string; messageId: string }[];
  failed: { recipientId: string; errorCode: string }[];
}

interface CommitOutcome {
  /** False when the chunk was no longer this invocation's to finish (see below). */
  chunkCommitted: boolean;
  /** Recipients this commit actually moved, which is what the counters add. */
  recipientsMarkedSent: number;
  recipientsMarkedFailed: number;
}

/**
 * One transaction, locking in Cancel's order (campaign row, chunk, recipients)
 * so the two cannot deadlock.
 *
 * Recipient updates are forward-only (DISPATCH_FLOW s8 "Contract with the
 * send-chunk commit"): only PENDING or CANCELLED recipients move, because a
 * delivered webhook can land before this commit. The counters add the number
 * of rows that actually moved, so applying the same commit twice adds nothing.
 * The watchdog reconciles sent_count for recipients a webhook moved first.
 *
 * The recipient updates run even when the chunk is no longer SENDING (an
 * invocation that outlived its lease, then lost the chunk to Cancel): Resend
 * accepted these emails, and recording that is always correct.
 */
async function commitChunk(
  db: Database,
  input: SendChunkInput,
  rows: CommitRows,
  attemptLog: AttemptLogEntry[],
  providerResponse: Record<string, unknown> | null
): Promise<CommitOutcome> {
  return db.transaction(async (tx) => {
    await tx.select({ id: campaigns.id }).from(campaigns).where(eq(campaigns.id, input.campaignId)).for("update");

    const won = await tx
      .update(dispatchChunks)
      .set({
        status: "SENT",
        sentAt: sql`now()`,
        leaseUntil: null,
        attemptLog,
        providerResponse,
        lastError: null,
        lastProviderStatus: providerResponse ? 200 : null,
        nextAttemptAt: null,
        updatedAt: sql`now()`,
      })
      .where(and(eq(dispatchChunks.id, input.chunkId), eq(dispatchChunks.status, "SENDING")))
      .returning({ id: dispatchChunks.id });

    let recipientsMarkedSent = 0;
    let recipientsMarkedFailed = 0;

    if (rows.sent.length > 0) {
      const values = JSON.stringify(rows.sent.map((r) => ({ id: r.recipientId, mid: r.messageId })));
      const moved = await tx.execute(sql`
        update campaign_recipients as r
        set status = 'SENT',
            sent_at = now(),
            resend_message_id = coalesce(r.resend_message_id, v.mid),
            attempt_count = r.attempt_count + 1,
            last_attempt_at = now()
        from jsonb_to_recordset(${values}::jsonb) as v(id uuid, mid text)
        where r.id = v.id
          and r.campaign_id = ${input.campaignId}
          and r.status in ${UNSENT_RECIPIENTS}
        returning r.id
      `);
      recipientsMarkedSent = moved.length;

      // A recipient a webhook already moved on still gets its message ID, the
      // fallback key the webhook receiver maps untagged events by.
      await tx.execute(sql`
        update campaign_recipients as r
        set resend_message_id = v.mid
        from jsonb_to_recordset(${values}::jsonb) as v(id uuid, mid text)
        where r.id = v.id
          and r.campaign_id = ${input.campaignId}
          and r.resend_message_id is null
      `);
    }

    if (rows.failed.length > 0) {
      const values = JSON.stringify(rows.failed.map((r) => ({ id: r.recipientId, code: r.errorCode })));
      const moved = await tx.execute(sql`
        update campaign_recipients as r
        set status = 'FAILED',
            error_code = v.code,
            attempt_count = r.attempt_count + 1,
            last_attempt_at = now()
        from jsonb_to_recordset(${values}::jsonb) as v(id uuid, code text)
        where r.id = v.id
          and r.campaign_id = ${input.campaignId}
          and r.status in ${UNSENT_RECIPIENTS}
        returning r.id
      `);
      recipientsMarkedFailed = moved.length;
    }

    if (recipientsMarkedSent > 0 || recipientsMarkedFailed > 0) {
      await tx
        .update(campaigns)
        .set({
          sentCount: sql`${campaigns.sentCount} + ${recipientsMarkedSent}`,
          failedCount: sql`${campaigns.failedCount} + ${recipientsMarkedFailed}`,
          updatedAt: sql`now()`,
        })
        .where(eq(campaigns.id, input.campaignId));
    }

    return { chunkCommitted: won.length > 0, recipientsMarkedSent, recipientsMarkedFailed };
  });
}

