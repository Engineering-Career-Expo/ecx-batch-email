import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { LEASE_CONFIG } from "../../../src/config/constants.js";
import { env } from "../../../src/config/env.js";
import {
  chunkMessage,
  watchdogMessage,
  type QStashApi,
  type QStashJsonRequest,
} from "../../../src/services/campaigns/adapters/qstash.js";
import {
  qstashWatchdogQueue,
  republishDeduplicationId,
  republishMessage,
  watchdogRunDeduplicationId,
  watchdogRunMessage,
} from "../../../src/services/queue/watchdog-qstash.js";

function fakeApi(overrides: Partial<QStashApi> = {}) {
  const api: QStashApi = {
    batchJSON: vi.fn(async (requests: QStashJsonRequest[]) =>
      requests.map((r) => ({ messageId: `msg_${r.deduplicationId}` }))
    ),
    publishJSON: vi.fn(async (r: QStashJsonRequest) => ({ messageId: `msg_${r.deduplicationId}` })),
    cancel: vi.fn(async (ids: string[]) => ({ cancelled: ids.length })),
    ...overrides,
  };
  return api;
}

describe("watchdog dedup IDs", () => {
  it("adds the attempt number to a republished chunk, so QStash does not drop it as the original", () => {
    expect(republishDeduplicationId("c1", 2, 0)).toBe("chunk_c1_e2_a0");
    expect(republishDeduplicationId("c1", 2, 3)).toBe("chunk_c1_e2_a3");
  });

  it("keeps run 0 identical to what dispatch arms, and suffixes later runs", () => {
    expect(watchdogRunDeduplicationId("k", 1, 0)).toBe("watchdog_k_e1");
    expect(watchdogRunDeduplicationId("k", 1, 7)).toBe("watchdog_k_e1_r7");
  });

  it.each([-1, 1.5, Number.NaN])("rejects a bad attempt or run (%s)", (n) => {
    expect(() => republishDeduplicationId("c", 0, n)).toThrow(RangeError);
    expect(() => watchdogRunDeduplicationId("k", 0, n)).toThrow(RangeError);
  });
});

describe("watchdog messages", () => {
  it("republishes the same send-chunk message dispatch sends, under a new dedup ID", () => {
    const campaignId = randomUUID();
    const chunk = { id: randomUUID(), epoch: 1, attempt: 2 };

    const message = republishMessage(campaignId, chunk);

    expect(message).toEqual({
      ...chunkMessage(campaignId, { id: chunk.id, epoch: 1 }),
      deduplicationId: `chunk_${chunk.id}_e1_a2`,
    });
  });

  it("re-arms with the dispatch watchdog's settings plus the run number", () => {
    const campaignId = randomUUID();

    const message = watchdogRunMessage(campaignId, 3, 5);

    expect(message).toEqual({
      ...watchdogMessage(campaignId, 3),
      body: { campaignId, epoch: 3, run: 5 },
      deduplicationId: `watchdog_${campaignId}_e3_r5`,
    });
    expect(message.url).toBe(`${env.APP_BASE_URL}/internal/jobs/watchdog`);
    expect(message.delay).toBe(LEASE_CONFIG.WATCHDOG_DELAY_SECONDS);
    expect(message.flowControl).toBeUndefined();
  });
});

describe("qstashWatchdogQueue", () => {
  it("republishes in batches of 100 and pairs results by position", async () => {
    const api = fakeApi();
    const chunks = Array.from({ length: 150 }, (_, i) => ({ id: `c${i}`, epoch: 0, attempt: 1 }));

    const published = await qstashWatchdogQueue(api).republishChunks("camp", chunks);

    expect(api.batchJSON).toHaveBeenCalledTimes(2);
    expect(published).toHaveLength(150);
    expect(published[149]).toEqual({ chunkId: "c149", messageId: "msg_chunk_c149_e0_a1" });
  });

  it("refuses a batch response whose length does not match", async () => {
    const api = fakeApi({ batchJSON: vi.fn(async () => [{ messageId: "only-one" }]) });
    await expect(
      qstashWatchdogQueue(api).republishChunks("camp", [
        { id: "a", epoch: 0, attempt: 0 },
        { id: "b", epoch: 0, attempt: 0 },
      ])
    ).rejects.toThrow("1 results for 2 messages");
  });

  it("re-arms and returns the message ID; a publish failure propagates", async () => {
    const api = fakeApi();
    await expect(qstashWatchdogQueue(api).rearm("camp", 0, 2)).resolves.toBe("msg_watchdog_camp_e0_r2");

    const down = fakeApi({ publishJSON: vi.fn(async () => Promise.reject(new Error("down"))) });
    await expect(qstashWatchdogQueue(down).rearm("camp", 0, 2)).rejects.toThrow("down");
  });
});
