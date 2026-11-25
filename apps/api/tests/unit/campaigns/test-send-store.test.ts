import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  memoryTestSendStore,
  redisTestSendStore,
  testSendKey,
  type RedisKv,
} from "../../../src/services/campaigns/adapters/test-send-store.js";
import { TEST_SEND_VALIDITY_SECONDS } from "../../../src/services/campaigns/control-config.js";
import type { TestSendRecord } from "../../../src/services/campaigns/ports.js";

const record = (overrides: Partial<TestSendRecord> = {}): TestSendRecord => ({
  campaignId: randomUUID(),
  templateVersionId: randomUUID(),
  sentBy: randomUUID(),
  sentTo: "chair@ecx.com.ng",
  messageId: "re_123",
  sentAt: "2026-11-25T10:00:00.000Z",
  ...overrides,
});

function fakeRedis() {
  const data = new Map<string, unknown>();
  const redis: RedisKv = {
    set: vi.fn(async (key: string, value: string) => {
      data.set(key, value);
      return "OK";
    }),
    get: vi.fn(async (key: string) => data.get(key) ?? null),
  };
  return { redis, data };
}

describe("memoryTestSendStore", () => {
  it("finds a record only for the exact campaign and template version", async () => {
    const store = memoryTestSendStore();
    const entry = record();
    await store.record(entry);

    expect(await store.find(entry.campaignId, entry.templateVersionId)).toEqual(entry);
    expect(await store.find(entry.campaignId, randomUUID())).toBeNull();
    expect(await store.find(randomUUID(), entry.templateVersionId)).toBeNull();
  });

  it("expires a record after the validity window", async () => {
    let now = Date.parse("2026-11-25T10:00:00Z");
    const store = memoryTestSendStore({ now: () => new Date(now) }, 60);
    const entry = record();
    await store.record(entry);

    now += 59_999;
    expect(await store.find(entry.campaignId, entry.templateVersionId)).not.toBeNull();
    now += 1;
    expect(await store.find(entry.campaignId, entry.templateVersionId)).toBeNull();
  });

  it("keeps the latest test for a pair", async () => {
    const store = memoryTestSendStore();
    const first = record();
    await store.record(first);
    await store.record({ ...first, messageId: "re_456" });
    expect((await store.find(first.campaignId, first.templateVersionId))?.messageId).toBe("re_456");
  });

  it("returns copies, so callers cannot alter what is stored", async () => {
    const store = memoryTestSendStore();
    const entry = record();
    await store.record(entry);
    const found = await store.find(entry.campaignId, entry.templateVersionId);
    found!.templateVersionId = randomUUID();
    expect(await store.find(entry.campaignId, entry.templateVersionId)).toEqual(entry);
  });

  it("rejects a malformed record instead of storing it", async () => {
    const store = memoryTestSendStore();
    await expect(store.record(record({ campaignId: "not-a-uuid" }))).rejects.toThrow(/campaignId/);
    await expect(store.record(record({ sentAt: "yesterday" }))).rejects.toThrow(/sentAt/);
  });
});

describe("redisTestSendStore", () => {
  it("writes one key per (campaign, version) with the validity TTL", async () => {
    const { redis } = fakeRedis();
    const entry = record();
    await redisTestSendStore(redis).record(entry);

    expect(redis.set).toHaveBeenCalledWith(
      `ecx:test-send:${entry.campaignId}:${entry.templateVersionId}`,
      JSON.stringify(entry),
      { ex: TEST_SEND_VALIDITY_SECONDS }
    );
  });

  it("round-trips a record", async () => {
    const { redis } = fakeRedis();
    const store = redisTestSendStore(redis);
    const entry = record();
    await store.record(entry);
    expect(await store.find(entry.campaignId, entry.templateVersionId)).toEqual(entry);
  });

  // @upstash/redis deserializes JSON automatically by default.
  it("accepts a value the client already deserialized", async () => {
    const { redis, data } = fakeRedis();
    const entry = record();
    data.set(testSendKey(entry.campaignId, entry.templateVersionId), { ...entry });
    expect(await redisTestSendStore(redis).find(entry.campaignId, entry.templateVersionId)).toEqual(entry);
  });

  it("returns null for a missing key", async () => {
    const { redis } = fakeRedis();
    expect(await redisTestSendStore(redis).find(randomUUID(), randomUUID())).toBeNull();
  });

  it("fails closed on a corrupt or mismatched value", async () => {
    const { redis, data } = fakeRedis();
    const store = redisTestSendStore(redis);
    const entry = record();
    const key = testSendKey(entry.campaignId, entry.templateVersionId);

    data.set(key, "{not json");
    expect(await store.find(entry.campaignId, entry.templateVersionId)).toBeNull();

    data.set(key, JSON.stringify({ ...entry, messageId: undefined }));
    expect(await store.find(entry.campaignId, entry.templateVersionId)).toBeNull();

    data.set(key, JSON.stringify({ ...entry, templateVersionId: randomUUID() }));
    expect(await store.find(entry.campaignId, entry.templateVersionId)).toBeNull();
  });

  it("propagates an unreachable store instead of reporting 'no test send'", async () => {
    const redis: RedisKv = {
      set: vi.fn(async () => Promise.reject(new Error("ECONNREFUSED"))),
      get: vi.fn(async () => Promise.reject(new Error("ECONNREFUSED"))),
    };
    const store = redisTestSendStore(redis);
    await expect(store.find(randomUUID(), randomUUID())).rejects.toThrow("ECONNREFUSED");
    await expect(store.record(record())).rejects.toThrow("ECONNREFUSED");
  });
});
