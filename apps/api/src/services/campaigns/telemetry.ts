import { eq, sql } from 'drizzle-orm';
import { db as defaultDb } from '../../db/index.js';
import { campaignRecipients, dispatchChunks } from '../../db/schema.js';

export interface CampaignTelemetryCounts {
  sent_count: number;
  delivered_count: number;
  bounced_count: number;
  complained_count: number;
  suppressed_count: number;
  failed_count: number;
  total_chunks: number;
}

export async function getCampaignTelemetryCounts(
  campaignId: string,
  database = defaultDb,
): Promise<CampaignTelemetryCounts> {
  const statusRows = await database
    .select({
      status: campaignRecipients.status,
      count: sql<number>`count(*)::int`,
    })
    .from(campaignRecipients)
    .where(eq(campaignRecipients.campaignId, campaignId))
    .groupBy(campaignRecipients.status);

  const [chunkSummary] = await database
    .select({
      totalChunks: sql<number>`count(*)::int`,
    })
    .from(dispatchChunks)
    .where(eq(dispatchChunks.campaignId, campaignId));

  const countsByStatus = new Map<string, number>();
  for (const row of statusRows) {
    countsByStatus.set(row.status, Number(row.count));
  }

  return {
    sent_count: countsByStatus.get('SENT') ?? 0,
    delivered_count: countsByStatus.get('DELIVERED') ?? 0,
    bounced_count: countsByStatus.get('BOUNCED') ?? 0,
    complained_count: countsByStatus.get('COMPLAINED') ?? 0,
    suppressed_count: countsByStatus.get('SUPPRESSED') ?? 0,
    failed_count: countsByStatus.get('FAILED') ?? 0,
    total_chunks: Number(chunkSummary?.totalChunks ?? 0),
  };
}