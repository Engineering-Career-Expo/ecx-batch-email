import { randomUUID } from 'node:crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { db as defaultDb } from '../../db/index.js';
import { campaigns, campaignRecipients, dispatchChunks, suppressionList } from '../../db/schema.js';

export const CHUNK_SIZE = 100;

export interface PlanChunksResult {
  campaignId: string;
  chunkCount: number;
  plannedRecipientsCount: number;
  suppressedRecipientsCount: number;
  chunks: Array<{
    id: string;
    chunkIndex: number;
    recipientIds: string[];
  }>;
}

export async function planCampaignChunks(
  campaignId: string,
  chunkSize: number = CHUNK_SIZE,
  database = defaultDb,
): Promise<PlanChunksResult> {
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 100) {
    throw new Error(`Invalid chunkSize ${chunkSize}: must be an integer between 1 and 100`);
  }

  return database.transaction(async (tx) => {
    // Lock campaign row and require DRAFT status
    const [campaign] = await tx
      .select({
        id: campaigns.id,
        status: campaigns.status,
      })
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .for('update');

    if (!campaign) {
      throw new Error(`Campaign not found: ${campaignId}`);
    }

    if (campaign.status !== 'DRAFT') {
      throw new Error(`Cannot plan chunks for campaign ${campaignId} in status ${campaign.status}; expected DRAFT`);
    }

    // Collect recipient IDs already present in existing chunks so they are never re-planned
    const existingChunks = await tx
      .select({
        recipientIds: dispatchChunks.recipientIds,
      })
      .from(dispatchChunks)
      .where(eq(dispatchChunks.campaignId, campaignId));

    const alreadyChunkedIds = new Set<string>();
    for (const chunk of existingChunks) {
      for (const recipientId of chunk.recipientIds) {
        alreadyChunkedIds.add(recipientId);
      }
    }

    const pendingRows = await tx
      .select({
        id: campaignRecipients.id,
        email: campaignRecipients.email,
      })
      .from(campaignRecipients)
      .where(
        and(
          eq(campaignRecipients.campaignId, campaignId),
          eq(campaignRecipients.status, 'PENDING'),
        ),
      )
      .orderBy(asc(campaignRecipients.position));

    const unchunkedPendingRows = pendingRows.filter((row) => !alreadyChunkedIds.has(row.id));

    if (unchunkedPendingRows.length === 0) {
      return {
        campaignId,
        chunkCount: 0,
        plannedRecipientsCount: 0,
        suppressedRecipientsCount: 0,
        chunks: [],
      };
    }

    const candidateEmails = Array.from(new Set(unchunkedPendingRows.map((r) => r.email.toLowerCase())));
    const suppressedRows = await tx
      .select({ email: suppressionList.email })
      .from(suppressionList)
      .where(
        and(
          sql`lower(${suppressionList.email}) = ANY(SELECT jsonb_array_elements_text(${JSON.stringify(candidateEmails)}::jsonb))`,
          isNull(suppressionList.removedAt),
        ),
      );

    const suppressedSet = new Set(suppressedRows.map((s) => s.email.toLowerCase()));
    const suppressedIds: string[] = [];
    const activeRecipientIds: string[] = [];

    for (const row of unchunkedPendingRows) {
      if (suppressedSet.has(row.email.toLowerCase())) {
        suppressedIds.push(row.id);
      } else {
        activeRecipientIds.push(row.id);
      }
    }

    if (suppressedIds.length > 0) {
      await tx
        .update(campaignRecipients)
        .set({
          status: 'SUPPRESSED',
          errorCode: 'SUPPRESSED_AT_PLANNING',
        })
        .where(
          and(
            eq(campaignRecipients.campaignId, campaignId),
            eq(campaignRecipients.status, 'PENDING'),
            sql`${campaignRecipients.id} = ANY(SELECT jsonb_array_elements_text(${JSON.stringify(suppressedIds)}::jsonb)::uuid)`,
          ),
        );
    }

    if (activeRecipientIds.length === 0) {
      return {
        campaignId,
        chunkCount: 0,
        plannedRecipientsCount: 0,
        suppressedRecipientsCount: suppressedIds.length,
        chunks: [],
      };
    }

    // Continue chunkIndex after any existing chunks for this campaign
    const [{ maxIndex }] = await tx
      .select({
        maxIndex: sql<number>`coalesce(max(${dispatchChunks.chunkIndex}), -1)`,
      })
      .from(dispatchChunks)
      .where(eq(dispatchChunks.campaignId, campaignId));

    const startIndex = Number(maxIndex) + 1;
    const batches: Array<{
      id: string;
      campaignId: string;
      chunkIndex: number;
      recipientIds: string[];
      recipientCount: number;
      idempotencyKey: string;
      status: 'PLANNED';
    }> = [];

    for (let i = 0, offset = 0; i < activeRecipientIds.length; i += chunkSize, offset += 1) {
      const chunkId = randomUUID();
      const slice = activeRecipientIds.slice(i, i + chunkSize);

      batches.push({
        id: chunkId,
        campaignId,
        chunkIndex: startIndex + offset,
        recipientIds: slice,
        recipientCount: slice.length,
        idempotencyKey: `ecx/${campaignId}/chunk-${chunkId}`,
        status: 'PLANNED',
      });
    }

    const insertedChunks = await tx
      .insert(dispatchChunks)
      .values(batches)
      .returning({
        id: dispatchChunks.id,
        chunkIndex: dispatchChunks.chunkIndex,
        recipientIds: dispatchChunks.recipientIds,
      });

    return {
      campaignId,
      chunkCount: insertedChunks.length,
      plannedRecipientsCount: activeRecipientIds.length,
      suppressedRecipientsCount: suppressedIds.length,
      chunks: insertedChunks,
    };
  });
}