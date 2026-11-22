import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import ExcelJS from 'exceljs';
import { sanitizeAndValidateEmail, normalizeWhitespace } from '../src/services/ingestion/sanitization.js';
import {
  MAX_UPLOAD_BYTES,
  UploadSizeExceededError,
  parseCsvStream,
  parseXlsxStream,
} from '../src/services/ingestion/streaming-parser.js';
import { planCampaignChunks } from '../src/services/ingestion/chunk-planner.js';
import { freezeSendSet } from '../src/services/ingestion/suppression-guard.js';

const DRIZZLE_NAME = Symbol.for('drizzle:Name');

function resolveTableName(tbl: unknown, fallback: string): string {
  if (tbl && typeof tbl === 'object') {
    const symName = (tbl as Record<symbol, unknown>)[DRIZZLE_NAME];
    if (typeof symName === 'string') return symName;
    const internal = (tbl as { _?: { name?: unknown } })._?.name;
    if (typeof internal === 'string') return internal;
  }
  return fallback;
}

async function testSanitization() {
  const valid = sanitizeAndValidateEmail('  Mary.Test@Example.COM ');
  assert.equal(valid.isValid, true);
  assert.equal(valid.normalizedEmail, 'mary.test@example.com');

  const empty = sanitizeAndValidateEmail('   ');
  assert.equal(empty.isValid, false);
  assert.equal(empty.reason, 'EMPTY_EMAIL');

  const invalidDots = sanitizeAndValidateEmail('bad..user@example.com');
  assert.equal(invalidDots.isValid, false);
  assert.equal(invalidDots.reason, 'INVALID_FORMAT');

  assert.equal(normalizeWhitespace('  Ada   Lovelace  '), 'Ada Lovelace');
}

async function testCsvAndSizeCap() {
  const csv = [
    'email,full_name,track',
    '  ALICE@EXAMPLE.COM , Alice  Smith ,Backend',
    'invalid-email,Bob Jones,Frontend',
    'charlie@example.com,Charlie Day,AI',
  ].join('\n');

  const result = await parseCsvStream(Buffer.from(csv, 'utf8'));
  assert.equal(result.totalRowsRead, 3);
  assert.equal(result.validRows.length, 2);
  assert.equal(result.invalidRows.length, 1);
  assert.equal(result.validRows[0]?.email, 'alice@example.com');
  assert.equal(result.validRows[0]?.fullName, 'Alice Smith');
  assert.equal(result.validRows[0]?.metadata.track, 'Backend');

  const oversized = Buffer.alloc(MAX_UPLOAD_BYTES + 1024, 'a');
  await assert.rejects(
    () => parseCsvStream(Readable.from(oversized)),
    (err: unknown) => err instanceof UploadSizeExceededError && err.code === 'UPLOAD_SIZE_EXCEEDED',
  );
}

async function testXlsxStream() {
  const passThrough = new PassThrough();
  const chunks: Buffer[] = [];
  const collected = new Promise<Buffer>((resolve, reject) => {
    passThrough.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    passThrough.on('end', () => resolve(Buffer.concat(chunks)));
    passThrough.on('error', reject);
  });

  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: passThrough });
  const sheet = workbook.addWorksheet('Recipients');
  sheet.addRow(['email', 'name']).commit();
  sheet.addRow(['dana@example.com', 'Dana White']).commit();
  sheet.addRow(['not-an-email', 'Skip Me']).commit();
  sheet.commit();
  await workbook.commit();

  const xlsxBuffer = await collected;

  const parsed = await parseXlsxStream(xlsxBuffer);
  assert.equal(parsed.totalRowsRead, 2);
  assert.equal(parsed.validRows.length, 1);
  assert.equal(parsed.invalidRows.length, 1);
  assert.equal(parsed.validRows[0]?.email, 'dana@example.com');
}

function createMockDb() {
  const recipients = [
    {
      id: 'r1',
      campaignId: 'c1',
      email: 'u1@test.com',
      recipientName: 'User One',
      mergeData: { role: 'Dev' },
      status: 'PENDING' as string,
      errorCode: null as string | null,
      createdAt: new Date('2026-11-01T00:00:00Z'),
    },
    {
      id: 'r2',
      campaignId: 'c1',
      email: 'blocked@test.com',
      recipientName: 'Blocked User',
      mergeData: {},
      status: 'PENDING' as string,
      errorCode: null as string | null,
      createdAt: new Date('2026-11-01T00:01:00Z'),
    },
    {
      id: 'r3',
      campaignId: 'c1',
      email: 'u3@test.com',
      recipientName: 'User Three',
      mergeData: {},
      status: 'PENDING' as string,
      errorCode: null as string | null,
      createdAt: new Date('2026-11-01T00:02:00Z'),
    },
  ];

  const suppressedEmails = new Set(['blocked@test.com']);
  const chunks: Array<{
    id: string;
    campaignId: string;
    chunkIndex: number;
    recipientIds: string[];
    status: string;
  }> = [];

  const makeBuilder = (initialTable: string) => {
    let tableName = initialTable;
    let isPendingQuery = false;
    let selectedCols: Record<string, unknown> | null = null;
    let isMaxIndex = false;

    const builder: Record<string, unknown> = {
      from(tbl: unknown) {
        tableName = resolveTableName(tbl, tableName);
        return builder;
      },
      where() {
        if (tableName === 'campaign_recipients' && !selectedCols?.recipientName) {
          isPendingQuery = true;
        }
        return builder;
      },
      orderBy() {
        return builder;
      },
      then(resolve: (val: unknown) => void) {
        if (isMaxIndex) {
          const maxIdx = chunks.length === 0 ? -1 : Math.max(...chunks.map((c) => c.chunkIndex));
          return resolve([{ maxIndex: maxIdx }]);
        }
        if (tableName === 'campaign_recipients') {
          const rows = isPendingQuery
            ? recipients.filter((r) => r.status === 'PENDING')
            : recipients;
          if (selectedCols && 'recipientName' in selectedCols) {
            return resolve(rows);
          }
          return resolve(rows.map((r) => ({ id: r.id, email: r.email })));
        }
        if (tableName === 'suppression_list') {
          return resolve(Array.from(suppressedEmails).map((email) => ({ email })));
        }
        if (tableName === 'dispatch_chunks') {
          return resolve([...chunks]);
        }
        return resolve([]);
      },
    };

    const selectFn = (cols?: Record<string, unknown>) => {
      selectedCols = cols ?? null;
      isMaxIndex = Boolean(cols && 'maxIndex' in cols);
      return builder;
    };

    return { select: selectFn };
  };

  const tx = {
    select(cols?: Record<string, unknown>) {
      return makeBuilder('').select(cols);
    },
    update() {
      return {
        set(patch: Record<string, unknown>) {
          return {
            async where() {
              for (const r of recipients) {
                if (suppressedEmails.has(r.email.toLowerCase())) {
                  r.status = String(patch.status ?? 'SUPPRESSED');
                  r.errorCode = patch.errorCode ? String(patch.errorCode) : null;
                }
              }
            },
          };
        },
      };
    },
    insert() {
      return {
        values(items: Array<{ campaignId: string; chunkIndex: number; recipientIds: string[]; status: string }>) {
          const inserted = items.map((item, idx) => ({
            id: `chunk-${chunks.length + idx + 1}`,
            ...item,
          }));
          chunks.push(...inserted);
          return {
            async returning() {
              return inserted.map((c) => ({
                id: c.id,
                chunkIndex: c.chunkIndex,
                recipientIds: c.recipientIds,
              }));
            },
          };
        },
      };
    },
  };

  const mockDb = {
    async transaction<T>(fn: (trx: typeof tx) => Promise<T>): Promise<T> {
      return fn(tx);
    },
    addLateSuppression(email: string) {
      suppressedEmails.add(email.toLowerCase());
    },
  };

  return { mockDb, recipients };
}

async function testChunkPlannerAndSuppressionGuard() {
  const { mockDb, recipients } = createMockDb();

  const planned = await planCampaignChunks('c1', 2, mockDb as never);
  assert.equal(planned.suppressedRecipientsCount, 1);
  assert.equal(planned.plannedRecipientsCount, 2);
  assert.equal(planned.chunkCount, 1);
  assert.deepEqual(planned.chunks[0]?.recipientIds, ['r1', 'r3']);

  const r2 = recipients.find((r) => r.id === 'r2');
  assert.equal(r2?.status, 'SUPPRESSED');

  mockDb.addLateSuppression('u3@test.com');

  const frozen = await freezeSendSet('chunk-1', mockDb as never);
  assert.equal(frozen.eligibleRecipients.length, 1);
  assert.equal(frozen.eligibleRecipients[0]?.id, 'r1');
  assert.deepEqual(frozen.suppressedRecipientIds, ['r3']);
}

async function run() {
  await testSanitization();
  await testCsvAndSizeCap();
  await testXlsxStream();
  await testChunkPlannerAndSuppressionGuard();
  console.log('All ingestion checks passed.');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});