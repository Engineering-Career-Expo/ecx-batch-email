import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { z } from "zod";
import { campaigns, dispatchChunks } from "../../db/schema.js";
import { committed, type JobOutcome } from "../../lib/job-outcome.js";
import type { Database } from "../campaigns/ports.js";
import { appendAttempt, type AttemptLogEntry } from "./chunk-lease.js";

/**
 * POST /internal/jobs/chunk-failed: QStash's failure callback for send-chunk
 * messages (PRD v2 s3.4 "Final failure", DISPATCH_FLOW s2). QStash calls it
 * once a message has used up its retries, and also after a 489
 * non-retryable answer (verified in tests/spikes/phase1-qstash-spike.ts).
 *
 * It makes Postgres the durable failure record: the chunk becomes FAILED, its
 * still-PENDING recipients become FAILED, and failed_count moves with them.
 * "Retry failed chunks" (lifecycle.ts retryFailedChunks) is the way back.
 *
 * Most callbacks change nothing, by design:
 *   - after a 489, send-chunk has usually settled the chunk itself (FAILED,
 *     NEEDS_REVIEW, or a duplicate of a SENT chunk);
 *   - a paused or cancelled campaign's deliveries are answered 200, so they
 *     never exhaust;
 *   - the failed message may no longer be the chunk's current one (the
 *     watchdog republished it, or retry-failed re-planned it). Only a failure
 *     of the message stored in qstash_message_id settles the chunk, so a stale
 *     message can never fail a chunk that has a live one.
 * Every such case is acknowledged with 200 and logged.
 */

/**
 * The failure-callback body QStash sends (Upstash docs, "Callbacks"). Only the
 * fields used here are declared; the rest pass through. sourceBody and body
 * are base64.
 */
export const failureCallbackSchema = z.object({
  /** HTTP status of the last delivery attempt. */
  status: z.number().int().optional(),
  /** Last response body from send-chunk, base64. */
  body: z.string().optional(),
  retried: z.number().int().optional(),
  maxRetries: z.number().int().optional(),
  sourceMessageId: z.string().min(1).optional(),
  dlqId: z.string().optional(),
  url: z.string().optional(),
  /** The original send-chunk message body, base64. */
  sourceBody: z.string().min(1),
});

const sourceBodySchema = z.object({
  campaignId: z.string().uuid(),
  chunkId: z.string().uuid(),
});

export interface ChunkFailure {
  campaignId: string;
  chunkId: string;
  /** The QStash message that gave up. Undefined only if QStash omitted it. */
  sourceMessageId: string | undefined;
  lastStatus: number | null;
  /** send-chunk's last answer, decoded and trimmed, for the record. */
  lastResponse: string | null;
  retried: number | null;
  dlqId: string | null;
}

export type ParsedFailure = { ok: true; failure: ChunkFailure } | { ok: false; reason: string; details?: unknown };

/** Bounds what a response body can add to last_error and the logs. */
const MAX_RESPONSE_CHARS = 500;

/** Pure: raw callback bytes in, the failure it describes (or why it describes none) out. */
export function parseFailureCallback(raw: Buffer | undefined): ParsedFailure {
  let json: unknown;
  try {
    json = JSON.parse(raw?.toString("utf8") ?? "");
  } catch {
    return { ok: false, reason: "CALLBACK_NOT_JSON" };
  }

  const callback = failureCallbackSchema.safeParse(json);
  if (!callback.success) return { ok: false, reason: "INVALID_CALLBACK", details: callback.error.issues };

  let source: unknown;
  try {
    source = JSON.parse(Buffer.from(callback.data.sourceBody, "base64").toString("utf8"));
  } catch {
    return { ok: false, reason: "SOURCE_BODY_NOT_JSON" };
  }
  const ids = sourceBodySchema.safeParse(source);
  if (!ids.success) return { ok: false, reason: "INVALID_SOURCE_BODY", details: ids.error.issues };

  return {
    ok: true,
    failure: {
      campaignId: ids.data.campaignId,
      chunkId: ids.data.chunkId,
      sourceMessageId: callback.data.sourceMessageId,
      lastStatus: callback.data.status ?? null,
      lastResponse: decodeResponse(callback.data.body),
      retried: callback.data.retried ?? null,
      dlqId: callback.data.dlqId ?? null,
    },
  };
}

function decodeResponse(body: string | undefined): string | null {
  if (!body) return null;
  const text = Buffer.from(body, "base64").toString("utf8").trim();
  if (text === "") return null;
  return text.length > MAX_RESPONSE_CHARS ? `${text.slice(0, MAX_RESPONSE_CHARS)}...` : text;
}

export interface ChunkFailedDeps {
  db: Database;
  /** Epoch ms, for the attempt-log entry. Injected for tests. */
  now?: () => number;
}

/** Recipient code for everyone a failed chunk did not get to. */
export const CHUNK_FAILED_ERROR_CODE = "CHUNK_FAILED";

export async function recordChunkFailure(failure: ChunkFailure, deps: ChunkFailedDeps, log: Logger): Promise<JobOutcome> {
  const { db } = deps;
  const now = deps.now ?? Date.now;

  if (!failure.sourceMessageId) {
    // Without it the failed message cannot be matched to the chunk's current
    // one, and failing a chunk on a stale message would strand a live send.
    // The watchdog still recovers or escalates the chunk.
    log.warn("chunk-failed: callback carries no sourceMessageId; not settling the chunk");
    return committed({ ignored: "NO_SOURCE_MESSAGE_ID" });
  }
  const messageId = failure.sourceMessageId;

  const lastError =
    `QStash stopped delivering` +
    (failure.retried !== null ? ` after ${failure.retried} retries` : "") +
    (failure.lastStatus !== null ? ` (last response HTTP ${failure.lastStatus})` : "") +
    (failure.lastResponse ? `: ${failure.lastResponse}` : "");

  const result = await db.transaction(async (tx) => {
    // Lock order shared with Cancel and the send-chunk commit: campaign, chunk, recipients.
    const [campaign] = await tx
      .select({ id: campaigns.id })
      .from(campaigns)
      .where(eq(campaigns.id, failure.campaignId))
      .for("update");
    if (!campaign) return { kind: "ignored" as const, reason: "CAMPAIGN_NOT_FOUND" };

    const [chunk] = await tx
      .select({
        status: dispatchChunks.status,
        qstashMessageId: dispatchChunks.qstashMessageId,
        attemptCount: dispatchChunks.attemptCount,
        attemptLog: dispatchChunks.attemptLog,
        lastProviderStatus: dispatchChunks.lastProviderStatus,
        leaseLive: sql<boolean>`coalesce(${dispatchChunks.leaseUntil} >= now(), false)`,
      })
      .from(dispatchChunks)
      .where(and(eq(dispatchChunks.id, failure.chunkId), eq(dispatchChunks.campaignId, failure.campaignId)))
      .for("update");
    if (!chunk) return { kind: "ignored" as const, reason: "CHUNK_NOT_FOUND" };
    if (chunk.qstashMessageId !== messageId) {
      return { kind: "ignored" as const, reason: "SUPERSEDED_MESSAGE", chunkStatus: chunk.status };
    }

    const attemptLog = appendAttempt(Array.isArray(chunk.attemptLog) ? (chunk.attemptLog as AttemptLogEntry[]) : [], {
      n: chunk.attemptCount,
      at: new Date(now()).toISOString(),
      outcome: "qstash-exhausted",
      provider_status: chunk.lastProviderStatus,
      returned_status: failure.lastStatus ?? 0,
      duration_ms: 0,
      bisect_depth: 0,
      error: lastError,
    });

    // Unfinished and not mid-send. A live lease belongs to an invocation that
    // is still running (QStash timed it out, Node did not stop it); its own
    // outcome wins, and the watchdog covers it if that outcome is RETRY.
    const [failed] = await tx
      .update(dispatchChunks)
      .set({
        status: "FAILED",
        leaseUntil: null,
        nextAttemptAt: null,
        attemptLog,
        lastError: sql`${lastError} || coalesce('. Before that: ' || ${dispatchChunks.lastError}, '')`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(dispatchChunks.id, failure.chunkId),
          or(
            inArray(dispatchChunks.status, ["QUEUED", "RETRY"]),
            and(eq(dispatchChunks.status, "SENDING"), lt(dispatchChunks.leaseUntil, sql`now()`))
          )
        )
      )
      .returning({ id: dispatchChunks.id });

    if (!failed) {
      return {
        kind: "ignored" as const,
        reason: chunk.leaseLive ? "LEASE_HELD" : "CHUNK_ALREADY_SETTLED",
        chunkStatus: chunk.status,
      };
    }

    // Forward-only: only recipients nothing has happened to yet. SUPPRESSED,
    // CANCELLED and anything a webhook moved stay as they are.
    const moved = await tx.execute<{ id: string }>(sql`
      update campaign_recipients
      set status = 'FAILED', error_code = ${CHUNK_FAILED_ERROR_CODE}, last_attempt_at = now()
      where campaign_id = ${failure.campaignId}
        and status = 'PENDING'
        and id in (select unnest(recipient_ids) from dispatch_chunks where id = ${failure.chunkId})
      returning id
    `);

    if (moved.length > 0) {
      await tx
        .update(campaigns)
        .set({ failedCount: sql`${campaigns.failedCount} + ${moved.length}`, updatedAt: sql`now()` })
        .where(eq(campaigns.id, failure.campaignId));
    }

    return { kind: "failed" as const, recipientsFailed: moved.length, from: chunk.status };
  });

  if (result.kind === "ignored") {
    log.info({ ...result, sourceMessageId: messageId, lastStatus: failure.lastStatus }, "chunk-failed: nothing to settle");
    return committed({ ignored: result.reason, ...("chunkStatus" in result ? { chunkStatus: result.chunkStatus } : {}) });
  }

  log.error(
    {
      event: "chunk.failed",
      from: result.from,
      recipientsFailed: result.recipientsFailed,
      lastStatus: failure.lastStatus,
      retried: failure.retried,
      dlqId: failure.dlqId,
    },
    "chunk-failed: QStash gave up on the chunk; FAILED"
  );
  return committed({ chunkStatus: "FAILED", recipientsFailed: result.recipientsFailed });
}
