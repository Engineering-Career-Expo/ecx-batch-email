import { Redis } from "@upstash/redis";
import { z } from "zod";
import { env } from "../../../config/env.js";
import { logger } from "../../../lib/logger.js";
import { TEST_SEND_VALIDITY_SECONDS } from "../control-config.js";
import { systemClock, type Clock, type TestSendRecord, type TestSendStore } from "../ports.js";

/**
 * Where "a successful test send exists for (campaign, template version)" is
 * kept without a database column. One key per pair, expiring after
 * TEST_SEND_VALIDITY_SECONDS.
 *
 * Fails closed throughout: a missing, expired or unreadable record means "no
 * test send", which blocks dispatch until another test is sent. A store that
 * cannot be reached rejects, so the caller reports an outage rather than
 * telling the user to send a test that would not help.
 */

export const testSendKey = (campaignId: string, templateVersionId: string) =>
  `ecx:test-send:${campaignId}:${templateVersionId}`;

const recordSchema = z.object({
  campaignId: z.string().uuid(),
  templateVersionId: z.string().uuid(),
  sentBy: z.string().uuid(),
  sentTo: z.string().min(1),
  messageId: z.string().min(1),
  sentAt: z.string().datetime({ offset: true }),
});

function validated(entry: TestSendRecord): TestSendRecord {
  const parsed = recordSchema.safeParse(entry);
  if (!parsed.success) {
    throw new TypeError(`Invalid test-send record: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  }
  return parsed.data;
}

/**
 * A stored value only counts if it is well-formed AND is the record for the
 * pair that was asked about. Anything else is treated as absent.
 */
function readBack(raw: unknown, campaignId: string, templateVersionId: string): TestSendRecord | null {
  if (raw === null || raw === undefined) return null;

  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      value = undefined;
    }
  }

  const parsed = recordSchema.safeParse(value);
  if (!parsed.success || parsed.data.campaignId !== campaignId || parsed.data.templateVersionId !== templateVersionId) {
    logger.warn({ campaignId, templateVersionId }, "Ignoring an unreadable test-send record; a new test send is required");
    return null;
  }
  return parsed.data;
}

/** The two Redis calls this store makes; tests substitute a fake. */
export interface RedisKv {
  set(key: string, value: string, options: { ex: number }): Promise<unknown>;
  get(key: string): Promise<unknown>;
}

export function redisTestSendStore(
  redis: RedisKv = new Redis({ url: env.UPSTASH_REDIS_REST_URL!, token: env.UPSTASH_REDIS_REST_TOKEN! }),
  ttlSeconds: number = TEST_SEND_VALIDITY_SECONDS
): TestSendStore {
  return {
    async record(entry) {
      const record = validated(entry);
      // Stored as a JSON string; readBack accepts either a string or the
      // object the Upstash client's automatic deserialization returns.
      await redis.set(testSendKey(record.campaignId, record.templateVersionId), JSON.stringify(record), {
        ex: ttlSeconds,
      });
    },
    async find(campaignId, templateVersionId) {
      return readBack(await redis.get(testSendKey(campaignId, templateVersionId)), campaignId, templateVersionId);
    },
  };
}

/**
 * Per-process, for development and tests only: lost on restart and invisible
 * to other instances. Either failure blocks dispatch rather than allowing it,
 * so it is safe, just inconvenient. env.ts requires Redis in production.
 */
export function memoryTestSendStore(
  clock: Clock = systemClock,
  ttlSeconds: number = TEST_SEND_VALIDITY_SECONDS
): TestSendStore {
  const entries = new Map<string, { record: TestSendRecord; expiresAt: number }>();

  return {
    async record(entry) {
      const record = validated(entry);
      const now = clock.now().getTime();

      // Opportunistic sweep, so a long-lived dev server cannot grow without bound.
      if (entries.size >= 10_000) {
        for (const [key, value] of entries) {
          if (value.expiresAt <= now) entries.delete(key);
        }
      }

      entries.set(testSendKey(record.campaignId, record.templateVersionId), {
        record: { ...record },
        expiresAt: now + ttlSeconds * 1000,
      });
    },
    async find(campaignId, templateVersionId) {
      const key = testSendKey(campaignId, templateVersionId);
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= clock.now().getTime()) {
        entries.delete(key);
        return null;
      }
      return { ...entry.record };
    },
  };
}

export function createTestSendStore(): TestSendStore {
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
    return redisTestSendStore();
  }
  logger.warn("Upstash Redis not configured; test-send records are in memory (per-process, lost on restart).");
  return memoryTestSendStore();
}
