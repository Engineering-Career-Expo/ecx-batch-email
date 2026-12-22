import { and, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { LEASE_CONFIG, WATCHDOG_CONFIG } from "../../config/constants.js";
import { dispatchChunks } from "../../db/schema.js";
import type { Queryable } from "../campaigns/ports.js";

/**
 * Idempotency layer 2 (DISPATCH_FLOW s3 step 5, s4): the conditional UPDATE
 * that gives exactly one send-chunk invocation the right to call Resend.
 */

/** Chunk states a delivery may claim. An expired SENDING lease means its handler died. */
const CLAIMABLE = ["QUEUED", "RETRY"] as const;

const LEASE_INTERVAL = sql.raw(`interval '${LEASE_CONFIG.CHUNK_LEASE_DURATION_SECONDS} seconds'`);

/**
 * The ambiguity window (DISPATCH_FLOW s4): Resend keeps an idempotency key for
 * 24 hours, so a chunk first attempted longer ago than this must never reach
 * Resend again. Shared by the lease claim and the watchdog.
 */
export const AMBIGUITY_INTERVAL = sql.raw(`interval '${WATCHDOG_CONFIG.AMBIGUITY_WINDOW_HOURS} hours'`);

export const AMBIGUITY_WINDOW_MESSAGE =
  `Unresolved ${WATCHDOG_CONFIG.AMBIGUITY_WINDOW_HOURS}h after its first attempt. Resend's idempotency key ` +
  `expires at 24h, so it is not retried automatically: reconcile against Resend logs (tags campaign_id, chunk_id).`;

/** First attempted inside the window, or never attempted at all. */
const insideWindow = () =>
  or(isNull(dispatchChunks.firstAttemptAt), gt(dispatchChunks.firstAttemptAt, sql`now() - ${AMBIGUITY_INTERVAL}`));

/** States a delivery may claim: unstarted, or SENDING whose handler is gone. */
const claimableState = () =>
  or(
    inArray(dispatchChunks.status, [...CLAIMABLE]),
    and(eq(dispatchChunks.status, "SENDING"), lt(dispatchChunks.leaseUntil, sql`now()`))
  );

export interface ClaimedChunk {
  id: string;
  campaignId: string;
  /** This attempt's number, counted from 1. */
  attemptCount: number;
  /** The Resend Idempotency-Key, stored at planning time and never recomputed. */
  idempotencyKey: string;
  /**
   * Set by the first claim and never changed. Also the clock the email is
   * rendered with, so {{current_year}} cannot change between retries and
   * break Resend's same-key-same-payload rule.
   */
  firstAttemptAt: Date;
  attemptLog: AttemptLogEntry[];
}

/**
 * Claims the chunk for LEASE_CONFIG.CHUNK_LEASE_DURATION_SECONDS, or returns
 * null when another invocation holds a live lease or the chunk is not in a
 * claimable state. The lease outlasts QStash's HTTP timeout, so a lease can
 * only expire after its handler is gone.
 */
export async function claimChunkLease(q: Queryable, chunkId: string): Promise<ClaimedChunk | null> {
  const [row] = await q
    .update(dispatchChunks)
    .set({
      status: "SENDING",
      leaseUntil: sql`now() + ${LEASE_INTERVAL}`,
      attemptCount: sql`${dispatchChunks.attemptCount} + 1`,
      firstAttemptAt: sql`coalesce(${dispatchChunks.firstAttemptAt}, now())`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(dispatchChunks.id, chunkId),
        claimableState(),
        // Past the window a retry could send twice: Resend no longer
        // recognises the key. Refused here, atomically with the claim, so no
        // path (a late QStash retry, a resume, a dead watchdog) can get past it.
        insideWindow()
      )
    )
    .returning({
      id: dispatchChunks.id,
      campaignId: dispatchChunks.campaignId,
      attemptCount: dispatchChunks.attemptCount,
      idempotencyKey: dispatchChunks.idempotencyKey,
      firstAttemptAt: dispatchChunks.firstAttemptAt,
      attemptLog: dispatchChunks.attemptLog,
    });

  if (!row) return null;
  return {
    ...row,
    // Never null after the claim: the coalesce above sets it.
    firstAttemptAt: row.firstAttemptAt!,
    attemptLog: asAttemptLog(row.attemptLog),
  };
}

/**
 * After a refused claim: moves the chunk to NEEDS_REVIEW if the refusal was
 * the ambiguity window, and says whether it did. A chunk inside a live lease
 * is left to its holder, whose commit records what Resend accepted.
 */
export async function escalatePastWindow(q: Queryable, chunkId: string): Promise<boolean> {
  const rows = await q
    .update(dispatchChunks)
    .set({
      status: "NEEDS_REVIEW",
      leaseUntil: null,
      nextAttemptAt: null,
      lastError: sql`${AMBIGUITY_WINDOW_MESSAGE} || coalesce(' Last error: ' || ${dispatchChunks.lastError}, '')`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(dispatchChunks.id, chunkId),
        claimableState(),
        lt(dispatchChunks.firstAttemptAt, sql`now() - ${AMBIGUITY_INTERVAL}`)
      )
    )
    .returning({ id: dispatchChunks.id });
  return rows.length > 0;
}

/**
 * One line of dispatch_chunks.attempt_log (DATABASE_SCHEMA: the most recent 10
 * attempts). QStash's logs expire quickly, so this is the lasting answer to
 * "what happened to chunk 7?".
 */
export interface AttemptLogEntry {
  n: number;
  at: string;
  outcome: string;
  /** Resend's HTTP status; null when Resend was never reached or never answered. */
  provider_status: number | null;
  /** What this handler answered QStash. */
  returned_status: number;
  duration_ms: number;
  /** Deepest bisection level reached; 0 when the batch was not split. */
  bisect_depth: number;
  error: string | null;
}

export const ATTEMPT_LOG_LIMIT = 10;

export function appendAttempt(log: readonly AttemptLogEntry[], entry: AttemptLogEntry): AttemptLogEntry[] {
  return [...log, entry].slice(-ATTEMPT_LOG_LIMIT);
}

function asAttemptLog(value: unknown): AttemptLogEntry[] {
  return Array.isArray(value) ? (value as AttemptLogEntry[]) : [];
}
