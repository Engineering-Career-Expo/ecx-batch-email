import { and, eq, sql } from "drizzle-orm";
import { campaignRecipients, campaigns, chunkStatusEnum, dispatchChunks, recipientStatusEnum } from "../../db/schema.js";
import { NotFoundError } from "../../lib/errors.js";
import type { Queryable } from "./ports.js";

/**
 * Read-side helpers shared by the control services. Each is one indexed,
 * grouped query: dispatch_chunks(campaign_id, status) and the
 * campaign_recipients (campaign_id, email) unique index both lead with
 * campaign_id.
 */

export type ChunkStatus = (typeof chunkStatusEnum.enumValues)[number];
export type RecipientStatus = (typeof recipientStatusEnum.enumValues)[number];

/** Chunk states a campaign can still make progress on (DISPATCH_FLOW s6 "terminal" is the complement). */
export const IN_FLIGHT_CHUNK_STATUSES = ["PLANNED", "QUEUED", "SENDING", "RETRY"] as const satisfies readonly ChunkStatus[];

const zeroes = <K extends string>(keys: readonly K[]) =>
  Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;

export interface ChunkSummary {
  chunks: Record<ChunkStatus, number>;
  /** Planned recipients per chunk status (sum of recipient_count). */
  recipients: Record<ChunkStatus, number>;
  totalChunks: number;
  totalPlannedRecipients: number;
}

export async function chunkSummary(q: Queryable, campaignId: string): Promise<ChunkSummary> {
  const rows = await q
    .select({
      status: dispatchChunks.status,
      chunks: sql<number>`count(*)::int`,
      recipients: sql<number>`coalesce(sum(${dispatchChunks.recipientCount}), 0)::int`,
    })
    .from(dispatchChunks)
    .where(eq(dispatchChunks.campaignId, campaignId))
    .groupBy(dispatchChunks.status);

  const summary: ChunkSummary = {
    chunks: zeroes(chunkStatusEnum.enumValues),
    recipients: zeroes(chunkStatusEnum.enumValues),
    totalChunks: 0,
    totalPlannedRecipients: 0,
  };
  for (const row of rows) {
    summary.chunks[row.status] = row.chunks;
    summary.recipients[row.status] = row.recipients;
    summary.totalChunks += row.chunks;
    summary.totalPlannedRecipients += row.recipients;
  }
  return summary;
}

export async function recipientStatusCounts(q: Queryable, campaignId: string): Promise<Record<RecipientStatus, number>> {
  const rows = await q
    .select({ status: campaignRecipients.status, count: sql<number>`count(*)::int` })
    .from(campaignRecipients)
    .where(eq(campaignRecipients.campaignId, campaignId))
    .groupBy(campaignRecipients.status);

  const counts = zeroes(recipientStatusEnum.enumValues);
  for (const row of rows) counts[row.status] = row.count;
  return counts;
}

export async function countChunks(q: Queryable, campaignId: string, status: ChunkStatus): Promise<number> {
  const [row] = await q
    .select({ count: sql<number>`count(*)::int` })
    .from(dispatchChunks)
    .where(and(eq(dispatchChunks.campaignId, campaignId), eq(dispatchChunks.status, status)));
  return row?.count ?? 0;
}

export async function countRecipients(q: Queryable, campaignId: string, status: RecipientStatus): Promise<number> {
  const [row] = await q
    .select({ count: sql<number>`count(*)::int` })
    .from(campaignRecipients)
    .where(and(eq(campaignRecipients.campaignId, campaignId), eq(campaignRecipients.status, status)));
  return row?.count ?? 0;
}

/**
 * The campaign's current epoch (campaigns.epoch). Resume and retry-failed
 * increment it and stamp it on the chunks they republish, so every chunk's
 * epoch is at most the campaign's.
 */
export async function currentEpoch(q: Queryable, campaignId: string): Promise<number> {
  const [row] = await q.select({ epoch: campaigns.epoch }).from(campaigns).where(eq(campaigns.id, campaignId));
  if (!row) throw new NotFoundError("Campaign not found");
  return row.epoch;
}
