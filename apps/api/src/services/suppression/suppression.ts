import { and, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Logger } from "pino";
import { suppressionList, suppressionReasonEnum, users } from "../../db/schema.js";
import { ConflictError, NotFoundError, ValidationError } from "../../lib/errors.js";
import type { Queryable } from "../campaigns/ports.js";
import { sanitizeAndValidateEmail } from "../ingestion/sanitization.js";
import { SORT_KEY_FORMAT, encodeCursor, escapeLike, type ListCursor } from "./list-query.js";

/**
 * The global do-not-email list (PRD v2 s4, s9.9; DATABASE_SCHEMA s3.9).
 *
 * Every write path — webhook auto-suppression, manual add, one-click
 * unsubscribe — inserts through insertSuppressions, so the conflict rule that
 * the partial unique index depends on exists in exactly one place.
 */

export type SuppressionReason = (typeof suppressionReasonEnum.enumValues)[number];
export const SUPPRESSION_REASONS = suppressionReasonEnum.enumValues;

/**
 * Reasons an ADMIN may lift. The schema's reason column "decides whether an
 * admin may remove it" (DATABASE_SCHEMA s2):
 *
 *   HARD_BOUNCE  the address was undeliverable; it may have been fixed.
 *   MANUAL       a team decision, which the team may reverse.
 *
 * UNSUBSCRIBE and COMPLAINT are absent on purpose. Both record the person
 * withdrawing consent, and lifting them would resume mail to someone who asked
 * it to stop (NDPR). Only that person can opt back in, which is not an action
 * this API offers.
 */
export const REMOVABLE_REASONS = ["HARD_BOUNCE", "MANUAL"] as const satisfies readonly SuppressionReason[];

// ---------------------------------------------------------------------------
// Insert (shared by every write path)
// ---------------------------------------------------------------------------

export interface InsertSuppressionsInput {
  addresses: readonly string[];
  reason: SuppressionReason;
  bounceSubtype?: string | null;
  sourceCampaignId?: string | null;
  sourceRecipientId?: string | null;
  /** svix-id of the webhook event that caused the row. */
  sourceEventId?: string | null;
  notes?: string | null;
  /** NULL for automatic rows; the acting user for manual adds. */
  createdBy?: string | null;
}

/**
 * Inserts one active suppression per address and returns the rows created.
 *
 * The conflict target names the partial unique index
 * (email WHERE removed_at IS NULL): an address already actively suppressed is
 * a no-op, while one whose earlier suppression was lifted is suppressed again.
 * A plain ON CONFLICT (email) would not match that index and would error.
 *
 * Addresses are normalised with the ingestion sanitiser, so stored values
 * match campaign_recipients.email exactly; invalid ones are dropped.
 */
export async function insertSuppressions(
  q: Queryable,
  input: InsertSuppressionsInput
): Promise<Array<{ id: string; email: string }>> {
  const emails = [
    ...new Set(
      input.addresses
        .map((address) => sanitizeAndValidateEmail(address))
        .filter((r) => r.isValid && r.normalizedEmail)
        .map((r) => r.normalizedEmail as string)
    ),
  ];
  if (emails.length === 0) return [];

  return q
    .insert(suppressionList)
    .values(
      emails.map((email) => ({
        email,
        reason: input.reason,
        bounceSubtype: input.bounceSubtype ?? null,
        sourceCampaignId: input.sourceCampaignId ?? null,
        sourceRecipientId: input.sourceRecipientId ?? null,
        sourceEventId: input.sourceEventId ?? null,
        notes: input.notes ?? null,
        createdBy: input.createdBy ?? null,
      }))
    )
    .onConflictDoNothing({ target: suppressionList.email, where: sql`${suppressionList.removedAt} is null` })
    .returning({ id: suppressionList.id, email: suppressionList.email });
}

// ---------------------------------------------------------------------------
// Read model
// ---------------------------------------------------------------------------

export interface UserRef {
  id: string;
  fullName: string;
}

export interface SuppressionItem {
  id: string;
  email: string;
  reason: SuppressionReason;
  bounceSubtype: string | null;
  notes: string | null;
  sourceCampaignId: string | null;
  createdAt: Date;
  createdBy: UserRef | null;
  removedAt: Date | null;
  removedBy: UserRef | null;
}

const creator = alias(users, "creator");
const remover = alias(users, "remover");

/** One query shape for every read, so list and single-row responses cannot drift. */
function selectItems(q: Queryable) {
  return q
    .select({
      id: suppressionList.id,
      email: suppressionList.email,
      reason: suppressionList.reason,
      bounceSubtype: suppressionList.bounceSubtype,
      notes: suppressionList.notes,
      sourceCampaignId: suppressionList.sourceCampaignId,
      createdAt: suppressionList.createdAt,
      removedAt: suppressionList.removedAt,
      creatorId: creator.id,
      creatorName: creator.fullName,
      removerId: remover.id,
      removerName: remover.fullName,
      sortKey: sql<string>`to_char(${suppressionList.createdAt} at time zone 'UTC', ${SORT_KEY_FORMAT})`,
    })
    .from(suppressionList)
    .leftJoin(creator, eq(creator.id, suppressionList.createdBy))
    .leftJoin(remover, eq(remover.id, suppressionList.removedBy));
}

type ItemRow = Awaited<ReturnType<ReturnType<typeof selectItems>["where"]>>[number];

const toItem = (row: ItemRow): SuppressionItem => ({
  id: row.id,
  email: row.email,
  reason: row.reason,
  bounceSubtype: row.bounceSubtype,
  notes: row.notes,
  sourceCampaignId: row.sourceCampaignId,
  createdAt: row.createdAt,
  createdBy: row.creatorId ? { id: row.creatorId, fullName: row.creatorName as string } : null,
  removedAt: row.removedAt,
  removedBy: row.removerId ? { id: row.removerId, fullName: row.removerName as string } : null,
});

async function findOne(q: Queryable, where: SQL | undefined): Promise<SuppressionItem | null> {
  const [row] = await selectItems(q).where(where).limit(1);
  return row ? toItem(row) : null;
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

export interface ListFilters {
  status: "active" | "removed" | "all";
  reason?: SuppressionReason;
  /** Case-insensitive substring of the address; matched literally. */
  q?: string;
  limit: number;
  cursor?: ListCursor;
}

export interface SuppressionPage {
  items: SuppressionItem[];
  nextCursor: string | null;
}

/**
 * Newest first, keyset-paginated on (created_at DESC, id DESC). Keyset rather
 * than offset: rows arrive continuously from webhooks, and an offset page would
 * shift under the reader, repeating or skipping rows.
 *
 * At this table's scale (thousands of rows, PRD s2) the sort runs without a
 * dedicated index; add one on (created_at DESC, id DESC) if it ever grows.
 */
export async function listSuppressions(q: Queryable, filters: ListFilters): Promise<SuppressionPage> {
  const conditions: SQL[] = [];

  if (filters.status === "active") conditions.push(isNull(suppressionList.removedAt));
  if (filters.status === "removed") conditions.push(isNotNull(suppressionList.removedAt));
  if (filters.reason) conditions.push(eq(suppressionList.reason, filters.reason));

  // Stored addresses are lower-cased, so lower-casing the needle makes the
  // match case-insensitive without a function on the column.
  if (filters.q) conditions.push(sql`${suppressionList.email} like ${`%${escapeLike(filters.q.toLowerCase())}%`}`);

  // Compared entirely in SQL: the cursor's sort key is never turned into a JS
  // Date, which would drop its microseconds (see list-query.ts).
  if (filters.cursor) {
    conditions.push(
      sql`(${suppressionList.createdAt}, ${suppressionList.id}) < (${filters.cursor.t}::timestamptz, ${filters.cursor.id}::uuid)`
    );
  }

  // One extra row says whether another page exists, without a COUNT.
  const rows = await selectItems(q)
    .where(and(...conditions))
    .orderBy(desc(suppressionList.createdAt), desc(suppressionList.id))
    .limit(filters.limit + 1);

  const page = rows.slice(0, filters.limit);
  const last = page.at(-1);
  return {
    items: page.map(toItem),
    nextCursor: rows.length > filters.limit && last ? encodeCursor({ t: last.sortKey, id: last.id }) : null,
  };
}

// ---------------------------------------------------------------------------
// Manual add
// ---------------------------------------------------------------------------

export interface AddManualInput {
  email: string;
  note?: string;
  actorId: string;
}

/**
 * Suppresses an address on a user's request. Idempotent: an address already
 * actively suppressed is returned as it is, whatever its reason, with
 * created=false. Adding only ever stops mail, so a repeat is not an error.
 *
 * Takes effect for uploads and for chunks not yet claimed. A chunk whose
 * send_set was frozen before the add still sends to it: the frozen set is what
 * keeps retries byte-identical (idempotency layer 4, PRD s3.4).
 */
export async function addManualSuppression(
  q: Queryable,
  input: AddManualInput,
  log: Logger
): Promise<{ created: boolean; item: SuppressionItem }> {
  const sanitized = sanitizeAndValidateEmail(input.email);
  if (!sanitized.isValid || !sanitized.normalizedEmail) {
    throw new ValidationError("Email address is not valid", { field: "email", reason: sanitized.reason });
  }
  const email = sanitized.normalizedEmail;

  // Two passes cover the one race that matters: the active row this insert
  // conflicted with being lifted before it could be read back. The second
  // insert then succeeds.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [inserted] = await insertSuppressions(q, {
      addresses: [email],
      reason: "MANUAL",
      notes: input.note ?? null,
      createdBy: input.actorId,
    });

    if (inserted) {
      log.info({ event: "suppression.added", suppressionId: inserted.id, actorId: input.actorId }, "Address suppressed manually");
      const item = await findOne(q, eq(suppressionList.id, inserted.id));
      return { created: true, item: item as SuppressionItem };
    }

    const existing = await findOne(q, and(eq(suppressionList.email, email), isNull(suppressionList.removedAt)));
    if (existing) return { created: false, item: existing };
  }

  throw new ConflictError("The suppression changed while it was being added; try again.", { reason: "CONCURRENT_CHANGE" });
}

// ---------------------------------------------------------------------------
// Removal (soft)
// ---------------------------------------------------------------------------

export const SUPPRESSION_CONFLICT = {
  NOT_REMOVABLE: "SUPPRESSION_NOT_REMOVABLE",
} as const;

/**
 * Lifts a suppression. An UPDATE, never a DELETE (PRD s9.9): the row is the
 * evidence that the address was suppressed, and of who lifted it.
 *
 * The whole rule is in one conditional statement, so two admins racing, or a
 * removal racing a re-suppression, cannot produce an inconsistent row. Only
 * when it matches nothing is the row read, to say why.
 *
 * Idempotent: removing an already-removed row returns it unchanged, with the
 * original remover.
 *
 * Does not re-queue anyone. Recipients already marked SUPPRESSED in a campaign
 * stay SUPPRESSED (recipient status only moves forward); the address is
 * mailable again from the next upload.
 */
export async function removeSuppression(
  q: Queryable,
  input: { id: string; actorId: string },
  log: Logger
): Promise<SuppressionItem> {
  const [updated] = await q
    .update(suppressionList)
    .set({ removedAt: sql`now()`, removedBy: input.actorId })
    .where(
      and(
        eq(suppressionList.id, input.id),
        isNull(suppressionList.removedAt),
        inArray(suppressionList.reason, [...REMOVABLE_REASONS])
      )
    )
    .returning({ id: suppressionList.id, reason: suppressionList.reason });

  const item = await findOne(q, eq(suppressionList.id, input.id));
  if (!item) throw new NotFoundError("Suppression not found");

  if (updated) {
    log.info(
      { event: "suppression.removed", suppressionId: item.id, reason: item.reason, actorId: input.actorId },
      "Suppression lifted"
    );
    return item;
  }

  if (item.removedAt) return item;

  throw new ConflictError(
    `A ${item.reason} suppression records withdrawn consent and cannot be removed; only the recipient can opt back in.`,
    { reason: SUPPRESSION_CONFLICT.NOT_REMOVABLE, suppressionReason: item.reason }
  );
}
