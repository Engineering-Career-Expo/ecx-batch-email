import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db as defaultDb } from '../../db/index.js';
import {
  campaignRecipients,
  campaigns,
  suppressionList,
  uploads,
} from '../../db/schema.js';
import {
  MAX_UPLOAD_BYTES,
  parseRecipientUploadStream,
} from './streaming-parser.js';

const INSERT_BATCH_SIZE = 1000;
const SUPPRESSION_QUERY_BATCH_SIZE = 1000;
const MAX_ROW_ISSUES = 100;

export type IngestionMode = 'append' | 'replace';

export type IngestionErrorCode = 'NOT_FOUND' | 'NOT_DRAFT' | 'REPLACE_EMPTY';

export interface IngestionErrorDetails {
  rowIssues: RowIssue[];
  rowIssuesTruncated: boolean;
  counts: {
    rowsTotal: number;
    rowsValid: number;
    rowsInvalid: number;
    rowsDuplicate: number;
    rowsSuppressed: number;
  };
}

export class IngestionError extends Error {
  readonly code: IngestionErrorCode;
  readonly details?: IngestionErrorDetails;

  constructor(
    code: IngestionErrorCode,
    message: string,
    details?: IngestionErrorDetails,
  ) {
    super(message);
    this.name = 'IngestionError';
    this.code = code;
    this.details = details;
  }
}

export type RowIssueType =
  | 'INVALID_EMAIL'
  | 'DUPLICATE'
  | 'SUPPRESSED'
  | 'SYSTEM_ERROR';

export interface RowIssue {
  row: number;
  type: RowIssueType;
  rawValue: string;
  detail: string;
}

export interface IngestCampaignRecipientsInput {
  campaignId: string;
  filename: string;
  source: NodeJS.ReadableStream | Buffer;
  uploadedBy?: string | null;
  maxBytes?: number;
  mode?: IngestionMode;
}

export interface IngestCampaignRecipientsResult {
  uploadId: string;
  rowsTotal: number;
  rowsValid: number;
  rowsInvalid: number;
  rowsDuplicate: number;
  rowsSuppressed: number;
  rowIssues: RowIssue[];
  rowIssuesTruncated: boolean;
}

export interface RemoveRecipientResult {
  deletedId: string;
}

function finalizeIssues(allIssues: RowIssue[]): {
  rowIssues: RowIssue[];
  rowIssuesTruncated: boolean;
} {
  if (allIssues.length <= MAX_ROW_ISSUES) {
    return {
      rowIssues: allIssues,
      rowIssuesTruncated: false,
    };
  }
  return {
    rowIssues: allIssues.slice(0, MAX_ROW_ISSUES),
    rowIssuesTruncated: true,
  };
}

export async function ingestCampaignRecipients(
  input: IngestCampaignRecipientsInput,
  database = defaultDb,
): Promise<IngestCampaignRecipientsResult> {
  const mode: IngestionMode = input.mode ?? 'append';

  const parsed = await parseRecipientUploadStream(
    input.filename,
    input.source,
    input.maxBytes ?? MAX_UPLOAD_BYTES,
  );

  const [campaignCheck] = await database
    .select({
      id: campaigns.id,
      status: campaigns.status,
    })
    .from(campaigns)
    .where(eq(campaigns.id, input.campaignId));

  if (!campaignCheck) {
    throw new IngestionError('NOT_FOUND', `Campaign not found: ${input.campaignId}`);
  }

  if (campaignCheck.status !== 'DRAFT') {
    throw new IngestionError(
      'NOT_DRAFT',
      `Cannot ingest recipients for campaign ${input.campaignId} in status ${campaignCheck.status}; expected DRAFT`,
    );
  }

  const [uploadRow] = await database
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
    return await database.transaction(async (tx) => {
      const [campaign] = await tx
        .select({
          id: campaigns.id,
          status: campaigns.status,
        })
        .from(campaigns)
        .where(eq(campaigns.id, input.campaignId))
        .for('update');

      if (!campaign) {
        throw new IngestionError('NOT_FOUND', `Campaign not found: ${input.campaignId}`);
      }

      if (campaign.status !== 'DRAFT') {
        throw new IngestionError(
          'NOT_DRAFT',
          `Cannot ingest recipients for campaign ${input.campaignId} in status ${campaign.status}; expected DRAFT`,
        );
      }

      if (mode === 'replace') {
        await tx
          .delete(campaignRecipients)
          .where(eq(campaignRecipients.campaignId, input.campaignId));

        await tx
          .update(campaigns)
          .set({ totalRecipients: 0 })
          .where(
            and(
              eq(campaigns.id, input.campaignId),
              eq(campaigns.status, 'DRAFT'),
            ),
          );
      }

      // 1. Sort parser rejects into invalid vs duplicate-in-file
      const issues: RowIssue[] = [];
      let rowsInvalid = 0;
      let rowsDuplicate = 0;
      let rowsSuppressed = 0;

      for (const bad of parsed.invalidRows) {
        if (bad.reason === 'DUPLICATE_EMAIL') {
          rowsDuplicate += 1;
          issues.push({
            row: bad.rowNumber,
            type: 'DUPLICATE',
            rawValue: bad.rawEmail,
            detail: 'Duplicate email in uploaded file',
          });
        } else {
          rowsInvalid += 1;
          issues.push({
            row: bad.rowNumber,
            type: 'INVALID_EMAIL',
            rawValue: bad.rawEmail,
            detail: bad.reason,
          });
        }
      }

      // 2. Check active suppression list (removed_at IS NULL)
      const candidateEmails = Array.from(
        new Set(parsed.validRows.map((r) => r.email.toLowerCase())),
      );
      const suppressedEmails = new Set<string>();

      for (let i = 0; i < candidateEmails.length; i += SUPPRESSION_QUERY_BATCH_SIZE) {
        const batch = candidateEmails.slice(i, i + SUPPRESSION_QUERY_BATCH_SIZE);
        const rows = await tx
          .select({ email: suppressionList.email })
          .from(suppressionList)
          .where(
            and(
              inArray(suppressionList.email, batch),
              isNull(suppressionList.removedAt),
            ),
          );

        for (const r of rows) {
          suppressedEmails.add(r.email.toLowerCase());
        }
      }

      const sendableRows = parsed.validRows.filter((row) => {
        if (suppressedEmails.has(row.email.toLowerCase())) {
          rowsSuppressed += 1;
          issues.push({
            row: row.rowNumber,
            type: 'SUPPRESSED',
            rawValue: row.rawEmail,
            detail: 'Email is on the active suppression list',
          });
          return false;
        }
        return true;
      });

      // 3. Insert non-suppressed rows, catching any already in this campaign
      const [{ maxPosition }] = await tx
        .select({
          maxPosition: sql<number>`coalesce(max(${campaignRecipients.position}), 0)`,
        })
        .from(campaignRecipients)
        .where(eq(campaignRecipients.campaignId, input.campaignId));

      const basePosition = Number(maxPosition);

      const candidateValues = sendableRows.map((row, idx) => ({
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

      for (const item of candidateValues) {
        if (!insertedEmails.has(item.email.toLowerCase())) {
          rowsDuplicate += 1;
          issues.push({
            row: item.rowNumber,
            type: 'DUPLICATE',
            rawValue: item.rawEmail,
            detail: 'Email already exists in this campaign',
          });
        }
      }

      const rowsValid = insertedEmails.size;
      const rowsTotal = parsed.totalRowsRead;
      const { rowIssues, rowIssuesTruncated } = finalizeIssues(issues);

      if (mode === 'replace' && rowsValid === 0) {
        throw new IngestionError(
          'REPLACE_EMPTY',
          `Replace upload for campaign ${input.campaignId} produced 0 valid recipients; existing recipients preserved`,
          {
            rowIssues,
            rowIssuesTruncated,
            counts: {
              rowsTotal,
              rowsValid,
              rowsInvalid,
              rowsDuplicate,
              rowsSuppressed,
            },
          },
        );
      }

      if (rowsValid > 0) {
        await tx
          .update(campaigns)
          .set({
            totalRecipients: sql`coalesce(${campaigns.totalRecipients}, 0) + ${rowsValid}`,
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
          totalRows: rowsTotal,
          validRows: rowsValid,
          invalidRows: rowsInvalid + rowsDuplicate + rowsSuppressed,
          rowIssues,
          status: 'COMPLETED',
        })
        .where(eq(uploads.id, uploadId));

      return {
        uploadId,
        rowsTotal,
        rowsValid,
        rowsInvalid,
        rowsDuplicate,
        rowsSuppressed,
        rowIssues,
        rowIssuesTruncated,
      };
    });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await database
      .update(uploads)
      .set({
        status: 'FAILED',
        rowIssues: [
          {
            row: 0,
            type: 'SYSTEM_ERROR',
            rawValue: '',
            detail: errorMessage,
          },
        ],
      })
      .where(eq(uploads.id, uploadId))
      .catch(() => undefined);
    throw err;
  }
}

export async function removeRecipient(
  campaignId: string,
  recipientId: string,
  database = defaultDb,
): Promise<RemoveRecipientResult> {
  return database.transaction(async (tx) => {
    const [campaign] = await tx
      .select({
        id: campaigns.id,
        status: campaigns.status,
      })
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .for('update');

    if (!campaign) {
      throw new IngestionError('NOT_FOUND', `Campaign not found: ${campaignId}`);
    }

    if (campaign.status !== 'DRAFT') {
      throw new IngestionError(
        'NOT_DRAFT',
        `Cannot remove recipient from campaign ${campaignId} in status ${campaign.status}; expected DRAFT`,
      );
    }

    const [deleted] = await tx
      .delete(campaignRecipients)
      .where(
        and(
          eq(campaignRecipients.id, recipientId),
          eq(campaignRecipients.campaignId, campaignId),
        ),
      )
      .returning({ id: campaignRecipients.id });

    if (!deleted) {
      throw new IngestionError(
        'NOT_FOUND',
        `Recipient ${recipientId} not found in campaign ${campaignId}`,
      );
    }

    await tx
      .update(campaigns)
      .set({
        totalRecipients: sql`GREATEST(coalesce(${campaigns.totalRecipients}, 0) - 1, 0)`,
      })
      .where(eq(campaigns.id, campaignId));

    return { deletedId: deleted.id };
  });
}