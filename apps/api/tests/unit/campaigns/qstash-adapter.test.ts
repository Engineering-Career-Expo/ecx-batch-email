import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Client } from "@upstash/qstash";
import { LEASE_CONFIG, QSTASH_CONFIG } from "../../../src/config/constants.js";
import { env } from "../../../src/config/env.js";
import {
  FLOW_CONTROL_KEY,
  chunkMessage,
  qstashChunkPublisher,
  qstashMessageCanceller,
  qstashSdkBaseUrl,
  qstashWatchdogScheduler,
  sdkQStashApi,
  type QStashApi,
  type QStashJsonRequest,
} from "../../../src/services/campaigns/adapters/qstash.js";

function fakeApi(overrides: Partial<QStashApi> = {}) {
  const batches: QStashJsonRequest[][] = [];
  const api: QStashApi = {
    batchJSON: vi.fn(async (requests: QStashJsonRequest[]) => {
      batches.push(requests);
      return requests.map((r) => ({ messageId: `msg_${r.deduplicationId}` }));
    }),
    publishJSON: vi.fn(async (request: QStashJsonRequest) => ({ messageId: `msg_${request.deduplicationId}` })),
    cancel: vi.fn(async (ids: string[]) => ({ cancelled: ids.length })),
    ...overrides,
  };
  return { api, batches };
}

const chunks = (n: number, epoch = 0) => Array.from({ length: n }, () => ({ id: randomUUID(), epoch }));

describe("qstashSdkBaseUrl", () => {
  // The SDK prepends "/v2" itself; env.QSTASH_URL's default already ends in it.
  it("strips the API version so the SDK does not request /v2/v2/publish", () => {
    expect(qstashSdkBaseUrl("https://qstash.upstash.io/v2")).toBe("https://qstash.upstash.io");
    expect(qstashSdkBaseUrl("https://qstash.upstash.io/v2/")).toBe("https://qstash.upstash.io");
    expect(qstashSdkBaseUrl("https://qstash.upstash.io/v2/publish")).toBe("https://qstash.upstash.io");
  });

  it("leaves a bare or regional origin alone", () => {
    expect(qstashSdkBaseUrl("https://qstash.upstash.io")).toBe("https://qstash.upstash.io");
    expect(qstashSdkBaseUrl("https://qstash-eu-central-1.upstash.io/v2")).toBe("https://qstash-eu-central-1.upstash.io");
    expect(qstashSdkBaseUrl("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
  });
});

describe("chunkMessage", () => {
  const campaignId = randomUUID();
  const chunkId = randomUUID();

  // Settings come from config/constants.ts, the single source of truth.
  it("builds the DISPATCH_FLOW s2 message from QSTASH_CONFIG", () => {
    const message = chunkMessage(campaignId, { id: chunkId, epoch: 3 });
    expect(message).toEqual({
      url: `${env.APP_BASE_URL}/internal/jobs/send-chunk`,
      body: { campaignId, chunkId },
      deduplicationId: `chunk_${chunkId}_e3`,
      retries: QSTASH_CONFIG.RETRY_COUNT,
      retryDelay: QSTASH_CONFIG.RETRY_DELAY_EXPRESSION,
      timeout: QSTASH_CONFIG.HTTP_TIMEOUT_SECONDS,
      failureCallback: `${env.APP_BASE_URL}/internal/jobs/chunk-failed`,
      flowControl: {
        key: "resend-global",
        rate: QSTASH_CONFIG.FLOW_CONTROL.RATE,
        period: QSTASH_CONFIG.FLOW_CONTROL.PERIOD,
        parallelism: QSTASH_CONFIG.FLOW_CONTROL.PARALLELISM,
      },
    });
  });

  it("gives each message its own flow-control object", () => {
    const a = chunkMessage(campaignId, { id: chunkId, epoch: 0 });
    const b = chunkMessage(campaignId, { id: chunkId, epoch: 0 });
    expect(a.flowControl).not.toBe(b.flowControl);
  });

  it("carries IDs only, never recipient data", () => {
    expect(Object.keys(chunkMessage(campaignId, { id: chunkId, epoch: 0 }).body).sort()).toEqual(["campaignId", "chunkId"]);
  });

  it("uses a flow-control key QStash accepts", () => {
    expect(FLOW_CONTROL_KEY).toMatch(/^[A-Za-z0-9._-]+$/);
  });

  it("rejects an epoch that is negative, fractional or not finite", () => {
    for (const epoch of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => chunkMessage(campaignId, { id: chunkId, epoch })).toThrow(RangeError);
    }
  });
});

describe("qstashChunkPublisher", () => {
  const campaignId = randomUUID();

  it("publishes 250 chunks as batches of 100, 100 and 50, in order", async () => {
    const { api, batches } = fakeApi();
    const input = chunks(250);

    const published = await qstashChunkPublisher(api).publishCampaignChunks(campaignId, input);

    expect(batches.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(batches.flat().map((m) => (m.body as { chunkId: string }).chunkId)).toEqual(input.map((c) => c.id));
    expect(published).toEqual(input.map((c) => ({ chunkId: c.id, messageId: `msg_chunk_${c.id}_e0` })));
  });

  it("maps message IDs back by position, including deduplicated responses", async () => {
    const input = chunks(3);
    const { api } = fakeApi({
      batchJSON: vi.fn(async () => [
        { messageId: "m1" },
        { messageId: "m2-original", deduplicated: true },
        { messageId: "m3" },
      ]),
    });

    expect(await qstashChunkPublisher(api).publishCampaignChunks(campaignId, input)).toEqual([
      { chunkId: input[0]!.id, messageId: "m1" },
      { chunkId: input[1]!.id, messageId: "m2-original" },
      { chunkId: input[2]!.id, messageId: "m3" },
    ]);
  });

  it("makes no request for an empty list", async () => {
    const { api } = fakeApi();
    expect(await qstashChunkPublisher(api).publishCampaignChunks(campaignId, [])).toEqual([]);
    expect(api.batchJSON).not.toHaveBeenCalled();
  });

  it("refuses a response whose length does not match, since pairing would be guesswork", async () => {
    const { api } = fakeApi({ batchJSON: vi.fn(async () => [{ messageId: "only-one" }]) });
    await expect(qstashChunkPublisher(api).publishCampaignChunks(campaignId, chunks(2))).rejects.toThrow(
      /1 results for 2 messages/
    );
  });

  it("refuses a result without a messageId", async () => {
    const { api } = fakeApi({ batchJSON: vi.fn(async () => [{ messageId: "" }]) });
    await expect(qstashChunkPublisher(api).publishCampaignChunks(campaignId, chunks(1))).rejects.toThrow(/no messageId/);
  });

  it("propagates a failed slice", async () => {
    let call = 0;
    const { api } = fakeApi({
      batchJSON: vi.fn(async (requests: QStashJsonRequest[]) => {
        call += 1;
        if (call === 2) throw new Error("QStash 503");
        return requests.map(() => ({ messageId: randomUUID() }));
      }),
    });
    await expect(qstashChunkPublisher(api).publishCampaignChunks(campaignId, chunks(150))).rejects.toThrow("QStash 503");
  });

  it("validates every chunk before publishing any", async () => {
    const { api } = fakeApi();
    const input = [...chunks(150), { id: randomUUID(), epoch: -1 }];
    await expect(qstashChunkPublisher(api).publishCampaignChunks(campaignId, input)).rejects.toThrow(RangeError);
    expect(api.batchJSON).not.toHaveBeenCalled();
  });
});

describe("qstashWatchdogScheduler", () => {
  // Delay from LEASE_CONFIG (DISPATCH_FLOW.md s7: "Publish Watchdog with Delay: 60s").
  it("publishes a delayed, deduplicated watchdog with no flow control", async () => {
    const { api } = fakeApi();
    const campaignId = randomUUID();

    const messageId = await qstashWatchdogScheduler(api).arm(campaignId, 2);

    expect(messageId).toBe(`msg_watchdog_${campaignId}_e2`);
    expect(api.publishJSON).toHaveBeenCalledWith({
      url: `${env.APP_BASE_URL}/internal/jobs/watchdog`,
      body: { campaignId, epoch: 2 },
      deduplicationId: `watchdog_${campaignId}_e2`,
      delay: LEASE_CONFIG.WATCHDOG_DELAY_SECONDS,
      retries: QSTASH_CONFIG.RETRY_COUNT,
      retryDelay: QSTASH_CONFIG.RETRY_DELAY_EXPRESSION,
      timeout: QSTASH_CONFIG.HTTP_TIMEOUT_SECONDS,
    });
  });

  it("propagates a publish failure to the caller", async () => {
    const { api } = fakeApi({ publishJSON: vi.fn(async () => Promise.reject(new Error("down"))) });
    await expect(qstashWatchdogScheduler(api).arm(randomUUID(), 0)).rejects.toThrow("down");
  });
});

describe("qstashMessageCanceller", () => {
  it("de-duplicates, drops empty IDs and cancels in slices of 100", async () => {
    const { api } = fakeApi();
    const ids = Array.from({ length: 230 }, (_, i) => `m${i}`);

    const cancelled = await qstashMessageCanceller(api).cancelMessages([...ids, "m0", "", "m5"]);

    expect(cancelled).toBe(230);
    expect(vi.mocked(api.cancel).mock.calls.map(([slice]) => slice.length)).toEqual([100, 100, 30]);
  });

  it("never rejects: a failed slice is skipped and the rest still counted", async () => {
    let call = 0;
    const { api } = fakeApi({
      cancel: vi.fn(async (ids: string[]) => {
        call += 1;
        if (call === 1) throw new Error("QStash 500");
        return { cancelled: ids.length };
      }),
    });

    const ids = Array.from({ length: 150 }, (_, i) => `m${i}`);
    await expect(qstashMessageCanceller(api).cancelMessages(ids)).resolves.toBe(50);
  });

  it("makes no request when there is nothing to cancel", async () => {
    const { api } = fakeApi();
    expect(await qstashMessageCanceller(api).cancelMessages([])).toBe(0);
    expect(api.cancel).not.toHaveBeenCalled();
  });
});

describe("sdkQStashApi", () => {
  it("delegates to the SDK's batchJSON, publishJSON and messages.cancel", async () => {
    const client = {
      batchJSON: vi.fn(async () => [{ messageId: "b" }]),
      publishJSON: vi.fn(async () => ({ messageId: "p" })),
      messages: { cancel: vi.fn(async () => ({ cancelled: 1 })) },
    };
    const api = sdkQStashApi(client as unknown as Client);
    const request = chunkMessage(randomUUID(), { id: randomUUID(), epoch: 0 });

    await api.batchJSON([request]);
    await api.publishJSON(request);
    await api.cancel(["x"]);

    expect(client.batchJSON).toHaveBeenCalledWith([request]);
    expect(client.publishJSON).toHaveBeenCalledWith(request);
    expect(client.messages.cancel).toHaveBeenCalledWith(["x"]);
  });
});
