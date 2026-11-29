import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import {
  campaignRecipients,
  suppressionList,
  suppressionReasonEnum,
  type WebhookProcessResult,
} from "../../db/schema.js";
import type { RecipientStatus, Transaction } from "./types.js";
import { sanitizeAndValidateEmail } from "../ingestion/sanitization.js";
import type { ResendEvent } from "./resend-event.js";

/**
 * Forward-only recipient transitions and auto-suppression (PRD v2 s3.6,
 * DISPATCH_FLOW s8).
 *
 * The rules are data: each event type names the status it moves a recipient
 * to and the exact statuses it may move FROM. The order of events, not their
 * timestamps, decides: a transition applies only if the recipient is in one of
 * its source statuses, enforced inside a single conditional UPDATE so
 * concurrent events for one recipient cannot interleave. Provider timestamps
 * come from different Resend systems and can be skewed; "BOUNCED is terminal"
 * cannot.
 *
 * Statuses fall in three groups:
 *
 *   no provider evidence   PENDING, CANCELLED, SUPPRESSED, FAILED
 *                          Set by this service before or instead of sending.
 *                          Provider evidence overrides them: cancel lets
 *                          in-flight chunks finish, and a chunk the handler
 *                          declared FAILED may in fact have been accepted.
 *   accepted / delivered   SENT < DELIVERED
 *   terminal               BOUNCED, COMPLAINED. Nothing moves them.
 *
 * Two deliberate exceptions to "evidence overrides":
 *   - email.sent does not lift FAILED. email.failed can follow email.sent, so
 *     a late redelivered email.sent would otherwise undo the failure.
 *   - email.failed only applies to PENDING or SENT. It must never overwrite a
 *     delivery or bounce that was already reported.
 */

export type SuppressionReason = (typeof suppressionReasonEnum.enumValues)[number];

type StampColumn = "sentAt" | "deliveredAt" | "bouncedAt" | "complainedAt";

export interface TransitionRule {
  to: RecipientStatus;
  from: readonly RecipientStatus[];
  /** Column set to the provider's event time when the transition applies. */
  stamp: StampColumn | null;
}

const NO_EVIDENCE = ["PENDING", "CANCELLED", "SUPPRESSED"] as const satisfies readonly RecipientStatus[];
const BEFORE_DELIVERY = [...NO_EVIDENCE, "FAILED", "SENT"] as const satisfies readonly RecipientStatus[];
const BEFORE_TERMINAL = [...BEFORE_DELIVERY, "DELIVERED"] as const satisfies readonly RecipientStatus[];

/** Event types that change recipient state. Every other type is recorded and ignored. */
export const TRANSITIONS = {
  "email.sent": { to: "SENT", from: NO_EVIDENCE, stamp: "sentAt" },
  "email.delivered": { to: "DELIVERED", from: BEFORE_DELIVERY, stamp: "deliveredAt" },
  "email.bounced": { to: "BOUNCED", from: BEFORE_TERMINAL, stamp: "bouncedAt" },
  // Resend refused to send because the address is on ITS suppression list:
  // the address is known-bad, which for our purposes is a hard bounce.
  "email.suppressed": { to: "BOUNCED", from: BEFORE_TERMINAL, stamp: "bouncedAt" },
  "email.complained": { to: "COMPLAINED", from: BEFORE_TERMINAL, stamp: "complainedAt" },
  "email.failed": { to: "FAILED", from: ["PENDING", "SENT"], stamp: null },
} as const satisfies Record<string, TransitionRule>;

export type HandledEventType = keyof typeof TRANSITIONS;

export function transitionFor(type: string): TransitionRule | null {
  return Object.hasOwn(TRANSITIONS, type) ? TRANSITIONS[type as HandledEventType] : null;
}

/** Stored on BOUNCED recipients so the UI can say whether the bounce suppressed. */
export function bounceTypeFor(event: Pick<ResendEvent, "type" | "bounce">): string | null {
  if (event.type === "email.suppressed") return "Suppressed";
  if (event.type === "email.bounced") return event.bounce?.type ?? null;
  return null;
}

/** Marks a recipient FAILED by the provider, as opposed to by the chunk handler. */
export const PROVIDER_FAILED_CODE = "PROVIDER_FAILED";

/**
 * Whether an event must suppress the address. Decided by the event alone, not
 * by whether the recipient transition applied: a complaint that arrives after
 * a bounce is "stale" as a transition but must still be honoured.
 *
 * Only a Permanent bounce suppresses. Transient and Undetermined bounces, and
 * a bounce with no classification, do not: blocking an address on a temporary
 * failure would lose a real recipient, and the next send will tell us more.
 */
export function suppressionFor(
  event: Pick<ResendEvent, "type" | "bounce">
): { reason: SuppressionReason; subtype: string | null } | null {
  switch (event.type) {
    case "email.complained":
      return { reason: "COMPLAINT", subtype: null };
    case "email.suppressed":
      return { reason: "HARD_BOUNCE", subtype: event.bounce?.subType ?? "Suppressed" };
    case "email.bounced":
      return event.bounce?.type?.toLowerCase() === "permanent"
        ? { reason: "HARD_BOUNCE", subtype: event.bounce.subType }
        : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Applying an event. Runs inside the caller's transaction (event-ledger.ts).
// ---------------------------------------------------------------------------

export interface MappedRecipient {
  id: string;
  campaignId: string;
}

export interface ApplyOutcome {
  result: Exclude<WebhookProcessResult, "ERROR">;
  recipient: MappedRecipient | null;
  /** Set when the recipient's status changed. */
  transition: { from: RecipientStatus; to: RecipientStatus } | null;
  /** Suppression rows this event created (0 when already suppressed). */
  suppressed: number;
}

export async function applyEvent(tx: Transaction, event: ResendEvent, svixId: string): Promise<ApplyOutcome> {
  const ignored: ApplyOutcome = { result: "IGNORED", recipient: null, transition: null, suppressed: 0 };

  // A test send goes to the operator's own inbox and has no recipient row.
  if (event.isTest) return ignored;

  const rule = transitionFor(event.type);
  if (!rule) return ignored;

  const recipient = await lockRecipient(tx, event);
  const transition = recipient ? await transitionRecipient(tx, recipient, rule, event) : null;

  const suppression = suppressionFor(event);
  const suppressed = suppression
    ? await suppress(tx, {
        addresses: recipient ? [recipient.email] : unmappedAddresses(event),
        reason: suppression.reason,
        subtype: suppression.subtype,
        campaignId: recipient?.campaignId ?? null,
        recipientId: recipient?.id ?? null,
        svixId,
      })
    : 0;

  const mapped = recipient ? { id: recipient.id, campaignId: recipient.campaignId } : null;
  const result: ApplyOutcome["result"] = !recipient
    ? "UNMAPPED"
    : transition || suppressed > 0
      ? "APPLIED"
      : "IGNORED_STALE";

  return { result, recipient: mapped, transition, suppressed };
}

/**
 * Which address an UNMAPPED event may suppress. Only an event naming exactly
 * one: campaign mail always has a single recipient, and for a message sent to
 * several addresses the payload does not say which one bounced or complained,
 * so suppressing all of them would block valid people.
 */
function unmappedAddresses(event: ResendEvent): readonly string[] {
  return event.to.length === 1 ? event.to : [];
}

interface LockedRecipient extends MappedRecipient {
  email: string;
  status: RecipientStatus;
}

/**
 * Resolves the recipient and locks its row for the rest of the transaction,
 * so the status read here is the one the update changes.
 *
 * The tag pair is authoritative when present: both IDs must match the same
 * row, and there is no fallback, so a tag naming another campaign's recipient
 * can never touch it. Without tags, Resend's email_id is matched against the
 * message ID recorded at chunk commit.
 */
async function lockRecipient(tx: Transaction, event: ResendEvent): Promise<LockedRecipient | null> {
  let where: SQL | undefined;
  if (event.campaignId && event.recipientId) {
    where = and(eq(campaignRecipients.id, event.recipientId), eq(campaignRecipients.campaignId, event.campaignId));
  } else if (event.emailId) {
    where = eq(campaignRecipients.resendMessageId, event.emailId);
  } else {
    return null;
  }

  const [row] = await tx
    .select({
      id: campaignRecipients.id,
      campaignId: campaignRecipients.campaignId,
      email: campaignRecipients.email,
      status: campaignRecipients.status,
    })
    .from(campaignRecipients)
    .where(where)
    .limit(1)
    .for("update");
  return row ?? null;
}

async function transitionRecipient(
  tx: Transaction,
  recipient: LockedRecipient,
  rule: TransitionRule,
  event: ResendEvent
): Promise<ApplyOutcome["transition"]> {
  if (!rule.from.includes(recipient.status)) return null;

  // Bound as an ISO string with a cast: Drizzle's postgres-js driver replaces
  // the timestamp serializers, so a raw Date inside a sql`` template cannot be
  // encoded (column-typed .set() values are mapped for us; raw params are not).
  const at = event.providerEventAt ? sql`${event.providerEventAt.toISOString()}::timestamptz` : sql`now()`;
  const set: PgUpdateSetSource<typeof campaignRecipients> = { status: rule.to };
  if (rule.stamp) {
    const column = campaignRecipients[rule.stamp];
    // First writer wins: the chunk commit may already have recorded sent_at.
    set[rule.stamp] = sql`coalesce(${column}, ${at})`;
  }
  if (event.emailId) {
    // Tag-mapped events can arrive before the chunk commit records the ID.
    set.resendMessageId = sql`coalesce(${campaignRecipients.resendMessageId}, ${event.emailId})`;
  }
  const bounceType = bounceTypeFor(event);
  if (bounceType) set.bounceType = bounceType;
  if (rule.to === "FAILED") set.errorCode = PROVIDER_FAILED_CODE;

  // The status predicate is repeated in SQL so the rule holds even if a
  // caller ever skips the row lock above.
  const updated = await tx
    .update(campaignRecipients)
    .set(set)
    .where(and(eq(campaignRecipients.id, recipient.id), inArray(campaignRecipients.status, [...rule.from])))
    .returning({ id: campaignRecipients.id });

  return updated.length > 0 ? { from: recipient.status, to: rule.to } : null;
}

interface SuppressInput {
  addresses: readonly string[];
  reason: SuppressionReason;
  subtype: string | null;
  campaignId: string | null;
  recipientId: string | null;
  svixId: string;
}

/**
 * Inserts one active suppression per address. The conflict target names the
 * partial unique index (email WHERE removed_at IS NULL), so an address that is
 * already actively suppressed is a no-op, while an address whose earlier
 * suppression was lifted is suppressed again.
 */
async function suppress(tx: Transaction, input: SuppressInput): Promise<number> {
  const emails = [
    ...new Set(
      input.addresses
        .map((address) => sanitizeAndValidateEmail(address))
        .filter((r) => r.isValid && r.normalizedEmail)
        .map((r) => r.normalizedEmail as string)
    ),
  ];
  if (emails.length === 0) return 0;

  const inserted = await tx
    .insert(suppressionList)
    .values(
      emails.map((email) => ({
        email,
        reason: input.reason,
        bounceSubtype: input.subtype,
        sourceCampaignId: input.campaignId,
        sourceRecipientId: input.recipientId,
        sourceEventId: input.svixId,
      }))
    )
    .onConflictDoNothing({ target: suppressionList.email, where: sql`${suppressionList.removedAt} is null` })
    .returning({ id: suppressionList.id });
  return inserted.length;
}
