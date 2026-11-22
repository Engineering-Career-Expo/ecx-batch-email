import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db as defaultDb } from '../../db/index.js';
import { campaignRecipients, dispatchChunks, suppressionList } from '../../db/schema.js';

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
  return database.transaction(async (tx) => {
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
      .orderBy(asc(campaignRecipients.createdAt), asc(campaignRecipients.id));

    if (pendingRows.length === 0) {
      return {
        campaignId,
        chunkCount: 0,
        plannedRecipientsCount: 0,
        suppressedRecipientsCount: 0,
        chunks: [],
      };
    }

    const candidateEmails = Array.from(new Set(pendingRows.map((r) => r.email.toLowerCase())));
    const suppressedRows = await tx
      .select({ email: suppressionList.email })
      .from(suppressionList)
      .where(
        and(
          inArray(sql`lower(${suppressionList.email})`, candidateEmails),
          sql`${suppressionList}.removed_at is null`,
        ),
      );

    const suppressedSet = new Set(suppressedRows.map((s) => s.email.toLowerCase()));
    const suppressedIds: string[] = [];
    const activeRecipientIds: string[] = [];

    for (const row of pendingRows) {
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
        .where(inArray(campaignRecipients.id, suppressedIds));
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