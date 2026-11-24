import { and, eq, isNull, sql } from 'drizzle-orm';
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
        sendSet: dispatchChunks.sendSet,
      })
      .from(dispatchChunks)
      .where(eq(dispatchChunks.id, chunkId))
      .for('update');

    if (!chunk) {
      throw new Error(`Dispatch chunk not found: ${chunkId}`);
    }

    // Idempotency layer 4: if send_set is already frozen, return it without recomputing
    if (chunk.sendSet !== null && chunk.sendSet !== undefined) {
      if (chunk.sendSet.length === 0) {
        return {
          chunkId: chunk.id,
          campaignId: chunk.campaignId,
          eligibleRecipients: [],
          suppressedRecipientIds: [],
        };
      }

      const frozenRows = await tx
        .select({
          id: campaignRecipients.id,
          email: campaignRecipients.email,
          recipientName: campaignRecipients.recipientName,
          mergeData: campaignRecipients.mergeData,
        })
        .from(campaignRecipients)
        .where(
          and(
            eq(campaignRecipients.campaignId, chunk.campaignId),
            sql`${campaignRecipients.id} = ANY(SELECT jsonb_array_elements_text(${JSON.stringify(chunk.sendSet)}::jsonb)::uuid)`,
          ),
        );

      const frozenById = new Map(frozenRows.map((r) => [r.id, r]));
      const eligibleRecipients: FrozenRecipient[] = [];
      for (const id of chunk.sendSet) {
        const row = frozenById.get(id);
        if (row) {
          eligibleRecipients.push({
            id: row.id,
            email: row.email,
            recipientName: row.recipientName,
            mergeData: row.mergeData,
          });
        }
      }

      return {
        chunkId: chunk.id,
        campaignId: chunk.campaignId,
        eligibleRecipients,
        suppressedRecipientIds: [],
      };
    }

    if (chunk.recipientIds.length === 0) {
      await tx
        .update(dispatchChunks)
        .set({ sendSet: [], updatedAt: new Date() })
        .where(eq(dispatchChunks.id, chunk.id));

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
          sql`${campaignRecipients.id} = ANY(SELECT jsonb_array_elements_text(${JSON.stringify(chunk.recipientIds)}::jsonb)::uuid)`,
        ),
      );

    // Preserve the exact order defined in dispatch_chunks.recipient_ids
    const recipientById = new Map(recipients.map((r) => [r.id, r]));
    const orderedRecipients = chunk.recipientIds
      .map((id) => recipientById.get(id))
      .filter((r): r is NonNullable<typeof r> => Boolean(r));

    // Only evaluate PENDING recipients; never touch SENT, BOUNCED, etc.
    const pendingRecipients = orderedRecipients.filter((r) => r.status === 'PENDING');

    const emailsToCheck = Array.from(new Set(pendingRecipients.map((r) => r.email.toLowerCase())));
    const suppressedRows =
      emailsToCheck.length > 0
        ? await tx
            .select({ email: suppressionList.email })
            .from(suppressionList)
            .where(
              and(
                sql`lower(${suppressionList.email}) = ANY(SELECT jsonb_array_elements_text(${JSON.stringify(emailsToCheck)}::jsonb))`,
                isNull(suppressionList.removedAt),
              ),
            )
        : [];

    const suppressedEmails = new Set(suppressedRows.map((s) => s.email.toLowerCase()));
    const suppressedRecipientIds: string[] = [];
    const eligibleRecipients: FrozenRecipient[] = [];

    for (const recipient of pendingRecipients) {
      if (suppressedEmails.has(recipient.email.toLowerCase())) {
        suppressedRecipientIds.push(recipient.id);
      } else {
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
        .where(
          and(
            eq(campaignRecipients.campaignId, chunk.campaignId),
            eq(campaignRecipients.status, 'PENDING'),
            sql`${campaignRecipients.id} = ANY(SELECT jsonb_array_elements_text(${JSON.stringify(suppressedRecipientIds)}::jsonb)::uuid)`,
          ),
        );
    }

    const frozenSendSetIds = eligibleRecipients.map((r) => r.id);
    await tx
      .update(dispatchChunks)
      .set({
        sendSet: frozenSendSetIds,
        updatedAt: new Date(),
      })
      .where(eq(dispatchChunks.id, chunk.id));

    return {
      chunkId: chunk.id,
      campaignId: chunk.campaignId,
      eligibleRecipients,
      suppressedRecipientIds,
    };
  });
}