import { describe, expect, it } from 'vitest';
import { planCampaignChunks } from '../../../src/services/ingestion/chunk-planner.js';
import { freezeSendSet } from '../../../src/services/ingestion/suppression-guard.js';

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

function createMockDb(initialCampaignStatus = 'DRAFT') {
  const campaign = {
    id: 'c1',
    status: initialCampaignStatus,
  };

  const recipients = [
    {
      id: 'r1',
      campaignId: 'c1',
      position: 0,
      email: 'u1@test.com',
      recipientName: 'User One',
      mergeData: { role: 'Dev' },
      status: 'PENDING',
      errorCode: null as string | null,
      createdAt: new Date('2026-11-01T00:00:00Z'),
    },
    {
      id: 'r2',
      campaignId: 'c1',
      position: 1,
      email: 'blocked@test.com',
      recipientName: 'Blocked User',
      mergeData: {},
      status: 'PENDING',
      errorCode: null as string | null,
      createdAt: new Date('2026-11-01T00:01:00Z'),
    },
    {
      id: 'r3',
      campaignId: 'c1',
      position: 2,
      email: 'u3@test.com',
      recipientName: 'User Three',
      mergeData: {},
      status: 'PENDING',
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
    sendSet: string[] | null;
    status: string;
  }> = [];

  const makeBuilder = (initialTable: string) => {
    let tableName = initialTable;
    let selectedCols: Record<string, unknown> | null = null;
    let isMaxIndex = false;

    const builder: Record<string, unknown> = {
      from(tbl: unknown) {
        tableName = resolveTableName(tbl, tableName);
        return builder;
      },
      where() {
        return builder;
      },
      orderBy() {
        return builder;
      },
      for() {
        return builder;
      },
      then(resolve: (val: unknown) => void) {
        if (isMaxIndex) {
          const maxIdx = chunks.length === 0 ? -1 : Math.max(...chunks.map((c) => c.chunkIndex));
          return resolve([{ maxIndex: maxIdx }]);
        }
        if (tableName === 'campaigns') {
          return resolve([campaign]);
        }
        if (tableName === 'campaign_recipients') {
          if (selectedCols && 'status' in selectedCols) {
            return resolve(recipients);
          }
          if (selectedCols && 'recipientName' in selectedCols) {
            return resolve(recipients);
          }
          const pending = recipients.filter((r) => r.status === 'PENDING');
          return resolve(pending.map((r) => ({ id: r.id, email: r.email })));
        }
        if (tableName === 'suppression_list') {
          return resolve(Array.from(suppressedEmails).map((email) => ({ email })));
        }
        if (tableName === 'dispatch_chunks') {
          return resolve(chunks.map((c) => ({ ...c })));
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
    update(tbl: unknown) {
      const targetTable = resolveTableName(tbl, '');
      return {
        set(patch: Record<string, unknown>) {
          return {
            async where() {
              if (targetTable === 'dispatch_chunks') {
                if ('sendSet' in patch && chunks[0]) {
                  chunks[0].sendSet = (patch.sendSet as string[] | null) ?? null;
                }
                return;
              }
              for (const r of recipients) {
                if (r.status === 'PENDING' && suppressedEmails.has(r.email.toLowerCase())) {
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
            sendSet: null as string[] | null,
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

  return { mockDb, recipients, chunks };
}

describe('planCampaignChunks', () => {
  it('validates chunkSize bounds (1..100)', async () => {
    const { mockDb } = createMockDb();
    await expect(planCampaignChunks('c1', 0, mockDb as never)).rejects.toThrow(/chunkSize/i);
    await expect(planCampaignChunks('c1', 101, mockDb as never)).rejects.toThrow(/chunkSize/i);
    await expect(planCampaignChunks('c1', 1.5, mockDb as never)).rejects.toThrow(/chunkSize/i);
  });

  it('rejects non-DRAFT campaigns', async () => {
    const { mockDb } = createMockDb('SENDING');
    await expect(planCampaignChunks('c1', 10, mockDb as never)).rejects.toThrow(/DRAFT/);
  });

  it('plans active PENDING recipients once and does not double-chunk on re-run', async () => {
    const { mockDb, recipients } = createMockDb('DRAFT');

    const firstPlan = await planCampaignChunks('c1', 2, mockDb as never);
    expect(firstPlan.suppressedRecipientsCount).toBe(1);
    expect(firstPlan.plannedRecipientsCount).toBe(2);
    expect(firstPlan.chunkCount).toBe(1);
    expect(firstPlan.chunks[0]?.recipientIds).toEqual(['r1', 'r3']);
    expect(recipients.find((r) => r.id === 'r2')?.status).toBe('SUPPRESSED');

    // Re-running must exclude already-chunked recipients r1 and r3
    const secondPlan = await planCampaignChunks('c1', 2, mockDb as never);
    expect(secondPlan.chunkCount).toBe(0);
    expect(secondPlan.plannedRecipientsCount).toBe(0);
  });
});

describe('freezeSendSet', () => {
  it('persists send_set on first claim, returns cached send_set on retry, and never flips SENT recipients', async () => {
    const { mockDb, recipients, chunks } = createMockDb('DRAFT');
    await planCampaignChunks('c1', 2, mockDb as never);

    // Late suppression arrives before first lease claim
    mockDb.addLateSuppression('u3@test.com');

    const firstFreeze = await freezeSendSet('chunk-1', mockDb as never);
    expect(firstFreeze.eligibleRecipients.map((r) => r.id)).toEqual(['r1']);
    expect(firstFreeze.suppressedRecipientIds).toEqual(['r3']);
    expect(chunks[0]?.sendSet).toEqual(['r1']);

    // Simulate r1 already SENT and later added to suppression list before a retry
    const r1 = recipients.find((r) => r.id === 'r1')!;
    r1.status = 'SENT';
    mockDb.addLateSuppression('u1@test.com');

    const retryFreeze = await freezeSendSet('chunk-1', mockDb as never);
    expect(retryFreeze.eligibleRecipients.map((r) => r.id)).toEqual(['r1']);
    expect(r1.status).toBe('SENT');
  });
});