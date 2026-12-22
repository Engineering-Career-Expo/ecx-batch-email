import { and, eq, isNull, sql } from "drizzle-orm";
import { campaignRecipients, campaigns, suppressionList } from "../../db/schema.js";
import { NotFoundError } from "../../lib/errors.js";
import type { CampaignSenderFields } from "../email/sender.js";
import { CHUNK_SIZE } from "../ingestion/chunk-planner.js";
import { findMissingRequiredVariables } from "../templates/required-variables.js";
import {
  TEST_GATE_COLUMNS,
  dispatchBlockers,
  estimateSeconds,
  releaseGateBlockers,
  testSendBlocker,
  type DispatchBlocker,
} from "./dispatch.js";
import type { ControlDeps, Queryable } from "./ports.js";
import { countChunks, type CampaignStatus } from "./queries.js";

/**
 * GET /api/v1/campaigns/:id/dispatch-preview (PRD v2 s5, dispatch dialog).
 *
 * What POST /dispatch would do right now, without doing it: the numbers for
 * the confirmation dialog, and every reason the dispatch would be refused.
 * Read-only and lock-free, so it is advisory: POST /dispatch re-checks all of
 * it under its own lock, and something may change in between.
 */
export interface DispatchPreview {
  campaignId: string;
  status: CampaignStatus;
  /**
   * True for a SENDING campaign whose publish failed part-way: POST /dispatch
   * then republishes its PLANNED chunks ("Retry dispatch") instead of refusing.
   */
  retryDispatch: boolean;
  /** Recipients still PENDING. On a DRAFT, everyone dispatch would plan. */
  pendingRecipients: number;
  /** Pending recipients on the active suppression list; planning drops them. */
  suppressedCount: number;
  sendableRecipients: number;
  chunkSize: number;
  chunkCount: number;
  estimatedSeconds: number;
  testSentAt: string | null;
  /** Empty when POST /dispatch would go ahead. Same codes and messages as its 409s. */
  blockers: DispatchBlocker[];
}

/**
 * Pending recipients and how many of them are actively suppressed, matched on
 * lower(email) exactly as the chunk planner does. count(DISTINCT) so a
 * recipient matching two suppression rows that differ only in case still
 * counts once.
 */
async function recipientCounts(q: Queryable, campaignId: string): Promise<{ pending: number; suppressed: number }> {
  const [row] = await q
    .select({
      pending: sql<number>`count(distinct ${campaignRecipients.id})::int`,
      suppressed: sql<number>`count(distinct ${campaignRecipients.id}) filter (where ${suppressionList.id} is not null)::int`,
    })
    .from(campaignRecipients)
    .leftJoin(
      suppressionList,
      and(sql`lower(${suppressionList.email}) = lower(${campaignRecipients.email})`, isNull(suppressionList.removedAt))
    )
    .where(and(eq(campaignRecipients.campaignId, campaignId), eq(campaignRecipients.status, "PENDING")));
  return { pending: row?.pending ?? 0, suppressed: row?.suppressed ?? 0 };
}

/**
 * Blockers in the order dispatchCampaign checks them, but all of them rather
 * than the first. A non-DRAFT campaign stops at its status, as dispatch does:
 * the other gates do not apply to it.
 */
async function blockersFor(
  campaignId: string,
  campaign: { status: CampaignStatus } & CampaignSenderFields & Parameters<typeof testSendBlocker>[0],
  counts: { pending: number; suppressed: number },
  deps: ControlDeps
): Promise<{ blockers: DispatchBlocker[]; retryDispatch: boolean }> {
  if (campaign.status === "SENDING") {
    const retryDispatch = (await countChunks(deps.db, campaignId, "PLANNED")) > 0;
    return { retryDispatch, blockers: retryDispatch ? [] : [dispatchBlockers.alreadyDispatched()] };
  }
  if (campaign.status !== "DRAFT") {
    return { retryDispatch: false, blockers: [dispatchBlockers.invalidStatus(campaign.status)] };
  }

  const blockers = [...releaseGateBlockers(deps.settings, campaign)];
  const testSend = testSendBlocker(campaign);
  if (testSend) blockers.push(testSend);
  if (counts.pending === 0) {
    blockers.push(dispatchBlockers.noRecipients());
  } else {
    const missing = await findMissingRequiredVariables(deps.db, campaignId, campaign.templateVersionId);
    if (missing.length > 0) blockers.push(dispatchBlockers.missingRequiredVariables(missing));
    if (counts.pending === counts.suppressed) blockers.push(dispatchBlockers.noSendableRecipients(counts.suppressed));
  }
  return { retryDispatch: false, blockers };
}

export async function previewDispatch(campaignId: string, deps: ControlDeps): Promise<DispatchPreview> {
  const [campaign] = await deps.db
    .select({ ...TEST_GATE_COLUMNS })
    .from(campaigns)
    .where(eq(campaigns.id, campaignId))
    .limit(1);
  if (!campaign) throw new NotFoundError("Campaign not found");

  const counts = await recipientCounts(deps.db, campaignId);
  const { blockers, retryDispatch } = await blockersFor(campaignId, campaign, counts, deps);

  const sendableRecipients = counts.pending - counts.suppressed;
  const chunkCount = Math.ceil(sendableRecipients / CHUNK_SIZE);

  return {
    campaignId,
    status: campaign.status,
    retryDispatch,
    pendingRecipients: counts.pending,
    suppressedCount: counts.suppressed,
    sendableRecipients,
    chunkSize: CHUNK_SIZE,
    chunkCount,
    estimatedSeconds: estimateSeconds(chunkCount),
    testSentAt: campaign.testSentAt?.toISOString() ?? null,
    blockers,
  };
}
