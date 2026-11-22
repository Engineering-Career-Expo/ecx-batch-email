import { and, eq, inArray, sql } from 'drizzle-orm';
import { db as defaultDb } from '../../db/index.js';
import { campaignRecipients, dispatchChunks, suppressionList } from '../../db/schema.js';

export interface FrozenRecipient {
  id: string;
  email: string;
  recipientName: string;
  mergeData: unknown;
}

export interface FreezeSendSetResult {
  chunkId: string;
  campaignId: string;
  eligibleRecipients: FrozenRecipient[];
  suppressedRecipientIds: string[];
}

export async function freezeSendSet(
  chunkId: string,
  database = defaultDb,
): Promise<FreezeSendSetResult> {
  return database.transaction(async (tx) => {
    const [chunk] = await tx
      .select({
        id: dispatchChunks.id,
        campaignId: dispatchChunks.campaignId,
        recipientIds: dispatchChunks.recipientIds,
      })
      .from(dispatchChunks)
      .where(eq(dispatchChunks.id, chunkId));

    if (!chunk) {
      throw new Error(`Dispatch chunk not found: ${chunkId}`);
    }

    if (chunk.recipientIds.length === 0) {
      return {
        chunkId: chunk.id,
        campaignId: chunk.campaignId,
        eligibleRecipients: [],
        suppressedRecipientIds: [],
      };
    }

    const recipients = await tx
      .select({
        id: campaignRecipients.id,
        email: campaignRecipients.email,
        recipientName: campaignRecipients.recipientName,
        mergeData: campaignRecipients.mergeData,
        status: campaignRecipients.status,
      })
      .from(campaignRecipients)
      .where(
        and(
          eq(campaignRecipients.campaignId, chunk.campaignId),
          inArray(campaignRecipients.id, chunk.recipientIds),
        ),
      );

    // Preserve the exact order defined in dispatch_chunks.recipient_ids
    const recipientById = new Map(recipients.map((r) => [r.id, r]));
    const orderedRecipients = chunk.recipientIds
      .map((id) => recipientById.get(id))
      .filter((r): r is NonNullable<typeof r> => Boolean(r));

    const emailsToCheck = Array.from(new Set(orderedRecipients.map((r) => r.email.toLowerCase())));
    const suppressedRows =
      emailsToCheck.length > 0
        ? await tx
            .select({ email: suppressionList.email })
            .from(suppressionList)
            .where(
              and(
                inArray(sql`lower(${suppressionList.email})`, emailsToCheck),
                sql`${suppressionList}.removed_at is null`,
              ),
            )
        : [];

    const suppressedEmails = new Set(suppressedRows.map((s) => s.email.toLowerCase()));
    const suppressedRecipientIds: string[] = [];
    const eligibleRecipients: FrozenRecipient[] = [];

    for (const recipient of orderedRecipients) {
      if (suppressedEmails.has(recipient.email.toLowerCase())) {
        suppressedRecipientIds.push(recipient.id);
      } else if (recipient.status === 'PENDING') {
        eligibleRecipients.push({
          id: recipient.id,
          email: recipient.email,
          recipientName: recipient.recipientName,
          mergeData: recipient.mergeData,
        });
      }
    }

    if (suppressedRecipientIds.length > 0) {
      await tx
        .update(campaignRecipients)
        .set({
          status: 'SUPPRESSED',
          errorCode: 'SUPPRESSED_AT_SEND',
        })
        .where(inArray(campaignRecipients.id, suppressedRecipientIds));
    }

    return {
      chunkId: chunk.id,
      campaignId: chunk.campaignId,
      eligibleRecipients,
      suppressedRecipientIds,
    };
  });
}