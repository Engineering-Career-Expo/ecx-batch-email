import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Logger } from "pino";
import {
  campaignRecipients,
  campaigns,
  recipientStatusEnum,
  templateVersions,
  templates,
  tracks,
  users,
} from "../../db/schema.js";
import { ConflictError, NotFoundError, ValidationError } from "../../lib/errors.js";
import {
  afterPositionCursor,
  beforeTimestampCursor,
  encodeCursor,
  timestampSortKey,
  type PositionCursor,
  type TimestampCursor,
} from "../../lib/keyset-cursor.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import { emailDomain, isSenderDomainAllowed } from "./control-config.js";
import type { Database, Queryable } from "./ports.js";
import { chunkSummary, type CampaignStatus, type ChunkSummary, type RecipientStatus } from "./queries.js";

/**
 * Campaign create / read / update / delete (PRD v1.1 s5.3, unchanged in v2),
 * and the telemetry the dashboard polls (Contract 4).
 *
 * Edits and deletes are DRAFT-only. Each runs on the campaign row lock (or a
 * single conditional statement), so it cannot interleave with dispatch, which
 * takes the same lock: a campaign can never change underneath a send.
 *
 * Track scope is enforced by the routes (authorize + resolver) and, for the
 * list, inside the query.
 */

export const CAMPAIGN_CONFLICT = {
  NOT_DRAFT: "CAMPAIGN_NOT_DRAFT",
} as const;

export const CAMPAIGN_INVALID = {
  TEMPLATE_NOT_FOUND: "TEMPLATE_NOT_FOUND",
  TEMPLATE_NOT_PUBLISHED: "TEMPLATE_NOT_PUBLISHED",
  TEMPLATE_HAS_NO_VERSION: "TEMPLATE_HAS_NO_VERSION",
  TEMPLATE_TRACK_MISMATCH: "TEMPLATE_TRACK_MISMATCH",
  TRACK_NOT_FOUND: "TRACK_NOT_FOUND",
  SENDER_DOMAIN_NOT_ALLOWED: "SENDER_DOMAIN_NOT_ALLOWED",
} as const;

const notDraft = (status: CampaignStatus, action: string) =>
  new ConflictError(`A ${status} campaign cannot be ${action}; only DRAFT campaigns can.`, {
    reason: CAMPAIGN_CONFLICT.NOT_DRAFT,
    status,
  });

const invalid = (
  reason: (typeof CAMPAIGN_INVALID)[keyof typeof CAMPAIGN_INVALID],
  message: string,
  details: Record<string, unknown> = {}
) => new ValidationError(message, { reason, ...details });

// ---------------------------------------------------------------------------
// Read model
// ---------------------------------------------------------------------------

export interface UserRef {
  id: string;
  fullName: string;
}

export interface CampaignSummary {
  id: string;
  name: string;
  status: CampaignStatus;
  trackId: string | null;
  templateVersionId: string;
  totalRecipients: number;
  createdBy: UserRef | null;
  createdAt: Date;
  updatedAt: Date;
  dispatchedAt: Date | null;
}

/**
 * Live progress, derived from recipient statuses on every read (the schema
 * stores no delivered/bounced/complained counters, so nothing can drift).
 *
 *   sent  every recipient the provider accepted: SENT and everything that can
 *         only follow it (DELIVERED, BOUNCED, COMPLAINED)
 *   the rest are straight counts of one status each
 */
export interface CampaignCounters {
  totalRecipients: number;
  pending: number;
  sent: number;
  delivered: number;
  bounced: number;
  complained: number;
  suppressed: number;
  failed: number;
  cancelled: number;
}

export interface CampaignDetail extends CampaignSummary {
  epoch: number;
  /** The campaign's own sender, as stored. null means the default applies (see CreateCampaignInput). */
  fromName: string | null;
  fromEmail: string | null;
  replyToEmail: string | null;
  /** Why the campaign entered PAUSED_ERROR. Cleared on resume. */
  lastError: string | null;
  testSentAt: Date | null;
  testTemplateVersionId: string | null;
  counters: CampaignCounters;
  chunks: { total: number; byStatus: ChunkSummary["chunks"] };
}

const creator = alias(users, "creator");

const summaryColumns = {
  id: campaigns.id,
  name: campaigns.name,
  status: campaigns.status,
  trackId: campaigns.trackId,
  templateVersionId: campaigns.templateVersionId,
  totalRecipients: campaigns.totalRecipients,
  creatorId: creator.id,
  creatorName: creator.fullName,
  createdAt: campaigns.createdAt,
  updatedAt: campaigns.updatedAt,
  dispatchedAt: campaigns.dispatchedAt,
};

type SummaryRow = {
  id: string;
  name: string;
  status: CampaignStatus;
  trackId: string | null;
  templateVersionId: string;
  totalRecipients: number;
  creatorId: string | null;
  creatorName: string | null;
  createdAt: Date;
  updatedAt: Date;
  dispatchedAt: Date | null;
};

const toSummary = (row: SummaryRow): CampaignSummary => ({
  id: row.id,
  name: row.name,
  status: row.status,
  trackId: row.trackId,
  templateVersionId: row.templateVersionId,
  totalRecipients: row.totalRecipients,
  createdBy: row.creatorId ? { id: row.creatorId, fullName: row.creatorName as string } : null,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  dispatchedAt: row.dispatchedAt,
});

const ACCEPTED: readonly RecipientStatus[] = ["SENT", "DELIVERED", "BOUNCED", "COMPLAINED"];

async function counters(q: Queryable, campaignId: string): Promise<CampaignCounters> {
  // One grouped scan on the (campaign_id, status) index.
  const rows = await q
    .select({ status: campaignRecipients.status, n: sql<number>`count(*)::int` })
    .from(campaignRecipients)
    .where(eq(campaignRecipients.campaignId, campaignId))
    .groupBy(campaignRecipients.status);

  const by = Object.fromEntries(recipientStatusEnum.enumValues.map((s) => [s, 0])) as Record<RecipientStatus, number>;
  for (const row of rows) by[row.status] = row.n;

  return {
    totalRecipients: rows.reduce((sum, row) => sum + row.n, 0),
    pending: by.PENDING,
    sent: ACCEPTED.reduce((sum, s) => sum + by[s], 0),
    delivered: by.DELIVERED,
    bounced: by.BOUNCED,
    complained: by.COMPLAINED,
    suppressed: by.SUPPRESSED,
    failed: by.FAILED,
    cancelled: by.CANCELLED,
  };
}

/** The campaign plus live counters: GET /campaigns/:id, polled every few seconds. */
export async function getCampaign(q: Queryable, campaignId: string): Promise<CampaignDetail> {
  const [row] = await q
    .select({
      ...summaryColumns,
      epoch: campaigns.epoch,
      fromName: campaigns.fromName,
      fromEmail: campaigns.fromEmail,
      replyToEmail: campaigns.replyToEmail,
      lastError: campaigns.lastError,
      testSentAt: campaigns.testSentAt,
      testTemplateVersionId: campaigns.testTemplateVersionId,
    })
    .from(campaigns)
    .leftJoin(creator, eq(creator.id, campaigns.createdBy))
    .where(eq(campaigns.id, campaignId))
    .limit(1);
  if (!row) throw new NotFoundError("Campaign not found");

  // One after the other: q can be a transaction, where max_pipeline does not
  // apply and concurrent queries hang on the transaction pooler (db/index.ts).
  const live = await counters(q, campaignId);
  const chunks = await chunkSummary(q, campaignId);
  return {
    ...toSummary(row),
    epoch: row.epoch,
    fromName: row.fromName,
    fromEmail: row.fromEmail,
    replyToEmail: row.replyToEmail,
    lastError: row.lastError,
    testSentAt: row.testSentAt,
    testTemplateVersionId: row.testTemplateVersionId,
    counters: live,
    chunks: { total: chunks.totalChunks, byStatus: chunks.chunks },
  };
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

export interface CampaignListFilters {
  status?: CampaignStatus;
  trackId?: string;
  limit: number;
  cursor?: TimestampCursor;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * Newest first. A TRACK_LEAD sees only campaigns on their assigned tracks;
 * untracked campaigns are cross-cutting and hidden from leads, the same rule
 * isWithinTrackScope applies to a single campaign.
 */
export async function listCampaigns(
  q: Queryable,
  user: AuthenticatedUser,
  filters: CampaignListFilters
): Promise<Page<CampaignSummary>> {
  const conditions: SQL[] = [];

  if (user.role === "TRACK_LEAD") {
    if (user.trackIds.length === 0) return { items: [], nextCursor: null };
    conditions.push(inArray(campaigns.trackId, user.trackIds));
  }
  if (filters.status) conditions.push(eq(campaigns.status, filters.status));
  if (filters.trackId) conditions.push(eq(campaigns.trackId, filters.trackId));
  if (filters.cursor) conditions.push(beforeTimestampCursor(campaigns.createdAt, campaigns.id, filters.cursor));

  const rows = await q
    .select({ ...summaryColumns, sortKey: timestampSortKey(campaigns.createdAt) })
    .from(campaigns)
    .leftJoin(creator, eq(creator.id, campaigns.createdBy))
    .where(and(...conditions))
    .orderBy(desc(campaigns.createdAt), desc(campaigns.id))
    .limit(filters.limit + 1);

  const page = rows.slice(0, filters.limit);
  const last = page.at(-1);
  return {
    items: page.map(toSummary),
    nextCursor: rows.length > filters.limit && last ? encodeCursor({ t: last.sortKey, id: last.id }) : null,
  };
}

// ---------------------------------------------------------------------------
// Template pinning
// ---------------------------------------------------------------------------

/**
 * The template version a campaign will send, pinned at create/edit time so a
 * later template edit can never change a campaign's content (PRD s3.3, frozen
 * rendering). The template must be PUBLISHED, and either generic (no track)
 * or for the campaign's own track.
 */
async function pinTemplateVersion(q: Queryable, templateId: string, trackId: string | null): Promise<string> {
  const [template] = await q
    .select({ status: templates.status, trackId: templates.trackId })
    .from(templates)
    .where(eq(templates.id, templateId))
    .limit(1);

  if (!template) throw invalid(CAMPAIGN_INVALID.TEMPLATE_NOT_FOUND, "Template not found.");
  if (template.status !== "PUBLISHED") {
    throw invalid(CAMPAIGN_INVALID.TEMPLATE_NOT_PUBLISHED, "Only a PUBLISHED template can be used for a campaign.");
  }
  if (template.trackId && template.trackId !== trackId) {
    throw invalid(CAMPAIGN_INVALID.TEMPLATE_TRACK_MISMATCH, "This template belongs to a different track.");
  }

  const [version] = await q
    .select({ id: templateVersions.id })
    .from(templateVersions)
    .where(eq(templateVersions.templateId, templateId))
    .orderBy(desc(templateVersions.versionNumber))
    .limit(1);
  if (!version) throw invalid(CAMPAIGN_INVALID.TEMPLATE_HAS_NO_VERSION, "This template has no version to send.");
  return version.id;
}

/** tracks.id is a real FK, but a 400 beats the 500 a violated FK would give. */
async function assertTrackExists(q: Queryable, trackId: string | null): Promise<void> {
  if (!trackId) return;
  const [row] = await q.select({ id: tracks.id }).from(tracks).where(eq(tracks.id, trackId)).limit(1);
  if (!row) throw invalid(CAMPAIGN_INVALID.TRACK_NOT_FOUND, "Track not found.");
}

// ---------------------------------------------------------------------------
// Create / update / delete
// ---------------------------------------------------------------------------

export interface CreateCampaignInput {
  name: string;
  templateId: string;
  trackId: string | null;
  /**
   * The campaign's own sender. Each is optional: null (or omitted) stores
   * NULL, and the env default (DEFAULT_SENDER_NAME / DEFAULT_SENDER_EMAIL)
   * applies wherever the sender is resolved, exactly as for campaigns created
   * before these columns existed. A reply-to left NULL falls back to the
   * track's default_reply_to.
   */
  fromName?: string | null;
  fromEmail?: string | null;
  replyToEmail?: string | null;
}

export interface CampaignCreatePolicy {
  /** ALLOWED_SENDER_DOMAINS, lower-cased. Empty means the check is off (never in production). */
  allowedSenderDomains: readonly string[];
}

/**
 * The DB requires both addresses lower-case (campaigns_*_lower_check, 0007).
 * Lower-casing the whole address is safe here: every real mailbox provider
 * treats the local part case-insensitively, and the domain always is.
 */
const normalizeEmail = (email: string | null | undefined): string | null => {
  const trimmed = email?.trim().toLowerCase();
  return trimmed ? trimmed : null;
};

/**
 * A sender outside ALLOWED_SENDER_DOMAINS would be refused at dispatch by the
 * release gate. Refusing it here instead puts the error on the form, where it
 * can be fixed, rather than on the dispatch button after recipients are
 * uploaded and a test has been sent.
 */
function assertSenderDomainAllowed(fromEmail: string | null, policy: CampaignCreatePolicy): void {
  if (fromEmail === null || isSenderDomainAllowed(fromEmail, policy.allowedSenderDomains)) return;
  throw invalid(
    CAMPAIGN_INVALID.SENDER_DOMAIN_NOT_ALLOWED,
    `The sender domain "${emailDomain(fromEmail)}" is not allowed. Use an address on: ${policy.allowedSenderDomains.join(", ")}.`,
    { domain: emailDomain(fromEmail), allowedDomains: policy.allowedSenderDomains }
  );
}

export async function createCampaign(
  q: Queryable,
  user: AuthenticatedUser,
  input: CreateCampaignInput,
  policy: CampaignCreatePolicy,
  log: Logger
): Promise<CampaignDetail> {
  const fromEmail = normalizeEmail(input.fromEmail);
  const replyToEmail = normalizeEmail(input.replyToEmail);
  const fromName = input.fromName?.trim() || null;

  // No database work before the cheap, local check.
  assertSenderDomainAllowed(fromEmail, policy);
  await assertTrackExists(q, input.trackId);
  const templateVersionId = await pinTemplateVersion(q, input.templateId, input.trackId);

  const [created] = await q
    .insert(campaigns)
    .values({
      name: input.name,
      trackId: input.trackId,
      templateVersionId,
      fromName,
      fromEmail,
      replyToEmail,
      createdBy: user.id,
    })
    .returning({ id: campaigns.id });

  log.info(
    {
      event: "campaign.created",
      campaignId: created!.id,
      templateVersionId,
      // Which sender fields were set, not their values: the log stays free of addresses.
      customSender: { fromName: fromName !== null, fromEmail: fromEmail !== null, replyToEmail: replyToEmail !== null },
    },
    "Campaign created"
  );
  return getCampaign(q, created!.id);
}

export interface UpdateCampaignInput {
  name?: string;
  templateId?: string;
  /** null moves the campaign to "untracked". */
  trackId?: string | null;
}

/**
 * DRAFT-only edit, on the campaign row lock.
 *
 * Changing the template (or the track, which can make the current template
 * invalid) re-pins the template's latest version. Dispatch requires the tested
 * version to equal the pinned one, so a changed template forces a fresh test
 * send without any extra state here.
 */
export async function updateCampaign(
  db: Database,
  campaignId: string,
  input: UpdateCampaignInput,
  log: Logger
): Promise<CampaignDetail> {
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ status: campaigns.status, trackId: campaigns.trackId, templateVersionId: campaigns.templateVersionId })
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .for("update");
    if (!locked) throw new NotFoundError("Campaign not found");
    if (locked.status !== "DRAFT") throw notDraft(locked.status, "edited");

    const trackId = input.trackId === undefined ? locked.trackId : input.trackId;
    if (input.trackId !== undefined) await assertTrackExists(tx, trackId);

    let templateVersionId = locked.templateVersionId;
    if (input.templateId !== undefined) {
      templateVersionId = await pinTemplateVersion(tx, input.templateId, trackId);
    } else if (input.trackId !== undefined) {
      // The track moved: the pinned template must still be allowed on it.
      const [current] = await tx
        .select({ templateId: templateVersions.templateId })
        .from(templateVersions)
        .where(eq(templateVersions.id, locked.templateVersionId))
        .limit(1);
      if (current) templateVersionId = await pinTemplateVersion(tx, current.templateId, trackId);
    }

    await tx
      .update(campaigns)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        trackId,
        templateVersionId,
        updatedAt: sql`now()`,
      })
      .where(eq(campaigns.id, campaignId));

    log.info(
      { event: "campaign.updated", campaignId, fields: Object.keys(input), templateVersionId },
      "Campaign updated"
    );
    return getCampaign(tx, campaignId);
  });
}

/**
 * DRAFT-only delete, as one conditional statement. Uploads and recipients go
 * with it (ON DELETE CASCADE); suppression rows it caused keep their history
 * (source_campaign_id is ON DELETE SET NULL).
 */
export async function deleteCampaign(q: Queryable, campaignId: string, log: Logger): Promise<void> {
  const deleted = await q
    .delete(campaigns)
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.status, "DRAFT")))
    .returning({ id: campaigns.id });

  if (deleted.length > 0) {
    log.info({ event: "campaign.deleted", campaignId }, "Draft campaign deleted");
    return;
  }

  const [row] = await q.select({ status: campaigns.status }).from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
  if (!row) throw new NotFoundError("Campaign not found");
  throw notDraft(row.status, "deleted");
}

// ---------------------------------------------------------------------------
// Recipients
// ---------------------------------------------------------------------------

export interface RecipientItem {
  id: string;
  position: number;
  email: string;
  recipientName: string;
  status: RecipientStatus;
  errorCode: string | null;
  bounceType: string | null;
  sentAt: Date | null;
  deliveredAt: Date | null;
  bouncedAt: Date | null;
  complainedAt: Date | null;
}

/**
 * A campaign's recipients in file order (position, then id as a tie-break), for
 * the "Needs attention" view: filter by FAILED, BOUNCED, SUPPRESSED... The
 * caller has already resolved the campaign through the track-scope check.
 */
export async function listRecipients(
  q: Queryable,
  campaignId: string,
  filters: { status?: RecipientStatus; limit: number; cursor?: PositionCursor }
): Promise<Page<RecipientItem>> {
  const [exists] = await q.select({ id: campaigns.id }).from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
  if (!exists) throw new NotFoundError("Campaign not found");

  const conditions: SQL[] = [eq(campaignRecipients.campaignId, campaignId)];
  if (filters.status) conditions.push(eq(campaignRecipients.status, filters.status));
  if (filters.cursor) {
    conditions.push(afterPositionCursor(campaignRecipients.position, campaignRecipients.id, filters.cursor));
  }

  const rows = await q
    .select({
      id: campaignRecipients.id,
      position: campaignRecipients.position,
      email: campaignRecipients.email,
      recipientName: campaignRecipients.recipientName,
      status: campaignRecipients.status,
      errorCode: campaignRecipients.errorCode,
      bounceType: campaignRecipients.bounceType,
      sentAt: campaignRecipients.sentAt,
      deliveredAt: campaignRecipients.deliveredAt,
      bouncedAt: campaignRecipients.bouncedAt,
      complainedAt: campaignRecipients.complainedAt,
    })
    .from(campaignRecipients)
    .where(and(...conditions))
    .orderBy(asc(campaignRecipients.position), asc(campaignRecipients.id))
    .limit(filters.limit + 1);

  const page = rows.slice(0, filters.limit);
  const last = page.at(-1);
  return {
    items: page,
    nextCursor: rows.length > filters.limit && last ? encodeCursor({ p: last.position, id: last.id }) : null,
  };
}
