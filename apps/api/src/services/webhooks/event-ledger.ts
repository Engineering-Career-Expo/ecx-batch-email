import { performance } from "node:perf_hooks";
import { eq, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { webhookEvents, type WebhookProcessResult } from "../../db/schema.js";
import type { Database, Transaction } from "./types.js";
import { parseResendEvent, type ResendEvent } from "./resend-event.js";
import { applyEvent, type ApplyOutcome } from "./state-machine.js";

/**
 * Idempotent processing of one Resend webhook delivery (PRD v2 s3.6,
 * DATABASE_SCHEMA s3.10).
 *
 * Everything happens in ONE short transaction:
 *
 *   1. claim   INSERT the event into webhook_events, ON CONFLICT (event_id)
 *              DO NOTHING. No row back means this svix-id was already
 *              processed: acknowledge and stop.
 *   2. apply   recipient transition + auto-suppression (state-machine.ts).
 *   3. record  write the outcome onto the ledger row.
 *
 * Why one transaction and not "record, commit, then process": if processing
 * failed after the ledger row committed, Svix would redeliver, the redelivery
 * would hit the existing row and be acknowledged as a duplicate, and the event
 * (perhaps a hard bounce) would be lost for good. Here a failure rolls back
 * the claim too, the route answers 500, and the redelivery starts clean.
 *
 * Claiming first also serialises concurrent copies of one event: the second
 * insert waits on the unique index until the first commits, then conflicts.
 */

export interface WebhookDeps {
  db: Database;
}

export interface WebhookInput {
  /** The verified svix-id header: the event's idempotency key. */
  svixId: string;
  /** The verified, parsed body. */
  payload: unknown;
}

export type ProcessResult = WebhookProcessResult | "DUPLICATE";

export interface ProcessOutcome {
  result: ProcessResult;
  campaignId: string | null;
  recipientId: string | null;
}

/** Bound on the parse error stored in error_message. */
const MAX_ERROR_LENGTH = 500;

export async function processResendEvent(deps: WebhookDeps, input: WebhookInput, log: Logger): Promise<ProcessOutcome> {
  const startedAt = performance.now();
  const parsed = parseResendEvent(input.payload);
  const event = parsed.ok ? parsed.event : null;
  const eventType = parsed.ok ? parsed.event.type : (parsed.type ?? "unknown");

  const applied = await deps.db.transaction(async (tx) => {
    const ledgerId = await claim(tx, input, eventType, event);
    if (!ledgerId) return null;

    if (!parsed.ok) {
      await record(tx, ledgerId, { result: "ERROR", recipient: null, errorMessage: parsed.reason });
      return { result: "ERROR", recipient: null, transition: null, suppressed: 0 } as const;
    }

    const outcome = await applyEvent(tx, parsed.event, input.svixId);
    await record(tx, ledgerId, { result: outcome.result, recipient: outcome.recipient, errorMessage: null });
    return outcome;
  });

  const durationMs = Math.round(performance.now() - startedAt);

  if (!applied) {
    log.info({ event: "webhook.duplicate", svixId: input.svixId, type: eventType, durationMs }, "Duplicate webhook acknowledged");
    return { result: "DUPLICATE", campaignId: null, recipientId: null };
  }

  logOutcome(log, { svixId: input.svixId, type: eventType, event, parsed, applied, durationMs });
  return {
    result: applied.result,
    campaignId: applied.recipient?.campaignId ?? null,
    recipientId: applied.recipient?.id ?? null,
  };
}

async function claim(
  tx: Transaction,
  input: WebhookInput,
  eventType: string,
  event: ResendEvent | null
): Promise<string | null> {
  const [row] = await tx
    .insert(webhookEvents)
    .values({
      eventId: input.svixId,
      eventType,
      // payload is NOT NULL, and a signed body of literal `null` is still a
      // genuine event to record: store JSON null rather than SQL NULL, which
      // would fail the insert and have Svix redeliver it indefinitely.
      payload: input.payload ?? sql`'null'::jsonb`,
      resendMessageId: event?.emailId ?? null,
      providerEventAt: event?.providerEventAt ?? null,
    })
    .onConflictDoNothing({ target: webhookEvents.eventId })
    .returning({ id: webhookEvents.id });
  return row?.id ?? null;
}

async function record(
  tx: Transaction,
  ledgerId: string,
  outcome: { result: WebhookProcessResult; recipient: ApplyOutcome["recipient"]; errorMessage: string | null }
): Promise<void> {
  await tx
    .update(webhookEvents)
    .set({
      processResult: outcome.result,
      campaignId: outcome.recipient?.campaignId ?? null,
      recipientId: outcome.recipient?.id ?? null,
      errorMessage: outcome.errorMessage?.slice(0, MAX_ERROR_LENGTH) ?? null,
      processed: true,
      processedAt: sql`now()`,
    })
    .where(eq(webhookEvents.id, ledgerId));
}

/**
 * One structured line per processed event, carrying campaignId (DATABASE_SCHEMA
 * s6.5). Never the payload or an address: both are personal data.
 *
 * warn for anything an operator should look at: unusable payloads, events that
 * match no recipient, malformed tags (a sender bug), and evidence overriding a
 * status this service set itself (CANCELLED/SUPPRESSED/FAILED), which means a
 * message went out that the database believed had not.
 */
function logOutcome(
  log: Logger,
  ctx: {
    svixId: string;
    type: string;
    event: ResendEvent | null;
    parsed: ReturnType<typeof parseResendEvent>;
    applied: Pick<ApplyOutcome, "recipient" | "transition" | "suppressed"> & { result: WebhookProcessResult };
    durationMs: number;
  }
): void {
  const { applied } = ctx;
  const fields = {
    event: "webhook.processed",
    svixId: ctx.svixId,
    type: ctx.type,
    campaignId: applied.recipient?.campaignId ?? ctx.event?.campaignId ?? null,
    recipientId: applied.recipient?.id ?? null,
    result: applied.result,
    transition: applied.transition,
    suppressed: applied.suppressed,
    tagIssues: ctx.event?.tagIssues.length ? ctx.event.tagIssues : undefined,
    parseError: ctx.parsed.ok ? undefined : ctx.parsed.reason,
    durationMs: ctx.durationMs,
  };

  const overrode =
    applied.transition !== null && ["CANCELLED", "SUPPRESSED", "FAILED"].includes(applied.transition.from);
  const needsAttention =
    applied.result === "ERROR" || applied.result === "UNMAPPED" || overrode || fields.tagIssues !== undefined;

  if (needsAttention) log.warn(fields, "Webhook processed with an anomaly");
  else log.info(fields, "Webhook processed");
}
