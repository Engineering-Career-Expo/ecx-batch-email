import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema.js';
import { campaignRecipients, uploads } from '../../db/schema.js';
import {
  MAX_UPLOAD_BYTES,
  parseRecipientUploadStream,
  type InvalidRecipientRow,
} from './streaming-parser.js';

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
  db: NodePgDatabase<typeof schema>,
): Promise<IngestCampaignRecipientsResult> {
  const [uploadRow] = await db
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
    const parsed = await parseRecipientUploadStream(
      input.filename,
      input.source,
      input.maxBytes ?? MAX_UPLOAD_BYTES,
    );

    const recipientValues = parsed.validRows.map((row) => ({
      campaignId: input.campaignId,
      position: row.rowNumber,
      email: row.email,
      recipientName: row.fullName ?? '',
      mergeData: row.metadata,
    }));

    if (recipientValues.length > 0) {
      await db
        .insert(campaignRecipients)
        .values(recipientValues)
        .onConflictDoNothing({
          target: [campaignRecipients.campaignId, campaignRecipients.email],
        });
    }

    const totalRows = parsed.totalRowsRead;
    const validCount = parsed.validRows.length;
    const invalidCount = parsed.invalidRows.length;
    const rowIssues = parsed.invalidRows;

    await db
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
      insertedCount: recipientValues.length,
      rowIssues,
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await db
      .update(uploads)
      .set({
        status: 'FAILED',
        rowIssues: [{ error: errorMessage }],
      })
      .where(eq(uploads.id, uploadId));
    throw err;
  }
}