import { and, eq, sql } from 'drizzle-orm';
import { db as defaultDb } from '../../db/index.js';
import { campaignRecipients, campaigns, uploads } from '../../db/schema.js';
import {
  MAX_UPLOAD_BYTES,
  parseRecipientUploadStream,
  type InvalidRecipientRow,
} from './streaming-parser.js';

const INSERT_BATCH_SIZE = 1000;

export interface IngestCampaignRecipientsInput {
  campaignId: string;
  filename: string;
  source: NodeJS.ReadableStream | Buffer;
  uploadedBy?: string | null;
  maxBytes?: number;
}

export interface IngestCampaignRecipientsResult {
  uploadId: string;
  status: 'COMPLETED' | 'FAILED';
  totalRows: number;
  validRows: number;
  invalidRows: number;
  insertedCount: number;
  rowIssues: InvalidRecipientRow[];
}

export async function ingestCampaignRecipients(
  input: IngestCampaignRecipientsInput,
  database = defaultDb,
): Promise<IngestCampaignRecipientsResult> {
  const parsed = await parseRecipientUploadStream(
    input.filename,
    input.source,
    input.maxBytes ?? MAX_UPLOAD_BYTES,
  );

  return database.transaction(async (tx) => {
    const [campaign] = await tx
      .select({
        id: campaigns.id,
        status: campaigns.status,
      })
      .from(campaigns)
      .where(eq(campaigns.id, input.campaignId))
      .for('update');

    if (!campaign) {
      throw new Error(`Campaign not found: ${input.campaignId}`);
    }

    if (campaign.status !== 'DRAFT') {
      throw new Error(
        `Cannot ingest recipients for campaign ${input.campaignId} in status ${campaign.status}; expected DRAFT`,
      );
    }

    const [uploadRow] = await tx
      .insert(uploads)
      .values({
        campaignId: input.campaignId,
        filename: input.filename,
        totalRows: 0,
        validRows: 0,
        invalidRows: 0,
        status: 'PROCESSING',
        uploadedBy: input.uploadedBy ?? null,
      })
      .returning();

    const uploadId = uploadRow!.id;

    try {
      const [{ maxPosition }] = await tx
        .select({
          maxPosition: sql<number>`coalesce(max(${campaignRecipients.position}), 0)`,
        })
        .from(campaignRecipients)
        .where(eq(campaignRecipients.campaignId, input.campaignId));

      const basePosition = Number(maxPosition);

      const candidateValues = parsed.validRows.map((row, idx) => ({
        rowNumber: row.rowNumber,
        rawEmail: row.rawEmail,
        position: basePosition + idx + 1,
        campaignId: input.campaignId,
        email: row.email,
        recipientName: row.fullName ?? '',
        mergeData: row.metadata,
      }));

      const insertedEmails = new Set<string>();

      for (let i = 0; i < candidateValues.length; i += INSERT_BATCH_SIZE) {
        const batch = candidateValues.slice(i, i + INSERT_BATCH_SIZE);
        const insertedRows = await tx
          .insert(campaignRecipients)
          .values(
            batch.map(({ rowNumber: _r, rawEmail: _e, ...dbRow }) => dbRow),
          )
          .onConflictDoNothing({
            target: [campaignRecipients.campaignId, campaignRecipients.email],
          })
          .returning({
            email: campaignRecipients.email,
          });

        for (const inserted of insertedRows) {
          insertedEmails.add(inserted.email.toLowerCase());
        }
      }

      const conflictIssues: InvalidRecipientRow[] = candidateValues
        .filter((item) => !insertedEmails.has(item.email.toLowerCase()))
        .map((item) => ({
          rowNumber: item.rowNumber,
          rawEmail: item.rawEmail,
          reason: 'ALREADY_IN_CAMPAIGN',
        }));

      const rowIssues: InvalidRecipientRow[] = [
        ...parsed.invalidRows,
        ...conflictIssues,
      ];

      const insertedCount = insertedEmails.size;
      const totalRows = parsed.totalRowsRead;
      const validCount = parsed.validRows.length;
      const invalidCount = rowIssues.length;

      if (insertedCount > 0) {
        await tx
          .update(campaigns)
          .set({
            totalRecipients: sql`coalesce(${campaigns.totalRecipients}, 0) + ${insertedCount}`,
          })
          .where(
            and(
              eq(campaigns.id, input.campaignId),
              eq(campaigns.status, 'DRAFT'),
            ),
          );
      }

      await tx
        .update(uploads)
        .set({
          totalRows,
          validRows: validCount,
          invalidRows: invalidCount,
          rowIssues,
          status: 'COMPLETED',
        })
        .where(eq(uploads.id, uploadId));

      return {
        uploadId,
        status: 'COMPLETED',
        totalRows,
        validRows: validCount,
        invalidRows: invalidCount,
        insertedCount,
        rowIssues,
      };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      await tx
        .update(uploads)
        .set({
          status: 'FAILED',
          rowIssues: [{ rowNumber: 0, rawEmail: '', reason: errorMessage }],
        })
        .where(eq(uploads.id, uploadId));
      throw err;
    }
  });
}