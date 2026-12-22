import { describe, expect, it } from "vitest";
import { RESEND_LIMITS } from "../../../src/config/constants.js";
import { MockBatchEmailSender } from "../../../src/services/email/mock-adapter.js";
import type { BatchSendResult, ResendBatchEmailItem } from "../../../src/services/email/types.js";
import { bisectRejectedBatch, type BisectionOptions } from "../../../src/services/queue/bisect.js";

const email = (address: string): ResendBatchEmailItem => ({
  from: '"ECX" <noreply@ecx.com.ng>',
  to: [address],
  subject: "Hi",
  html: "<p>Hi</p>",
  text: "Hi",
  headers: {},
  tags: [],
});

/** n emails; the positions in `bad` use an address the mock refuses. */
const batch = (n: number, bad: number[] = []) =>
  Array.from({ length: n }, (_, i) => email(bad.includes(i) ? `r${i}@reject.invalid` : `r${i}@ecx.test`));

const ROOT_REJECTION = { status: 422, message: "Invalid `to` field" };

/** A fake clock that only moves when the code sleeps. */
function fakeTime(start = 1_000_000) {
  let t = start;
  const slept: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      slept.push(ms);
      t += ms;
    },
    slept,
  };
}

function options(time = fakeTime(), overrides: Partial<BisectionOptions> = {}): BisectionOptions {
  return {
    keyFor: (path) => `ecx/c/chunk-k-b${path.length}-${path}`,
    deadlineMs: time.now() + 55_000,
    now: time.now,
    sleep: time.sleep,
    spacingMs: 0,
    ...overrides,
  };
}

describe("bisectRejectedBatch", () => {
  it("isolates the one bad email and accepts the other 99", async () => {
    const sender = new MockBatchEmailSender();
    // Position 0 is a worst case: it always lands in the larger half.
    const emails = batch(100, [0]);

    const result = await bisectRejectedBatch(emails, ROOT_REJECTION, sender, options());

    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(result.rejected).toEqual([expect.objectContaining({ index: 0, reason: "PROVIDER_REJECTED" })]);
    expect(result.messageIds.filter((id) => id !== null)).toHaveLength(99);
    expect(result.messageIds[0]).toBeNull();
    // 100 -> 50 -> 25 -> 13 -> 7 -> 4 -> 2 -> 1: seven levels, inside MAX_BISECT_DEPTH.
    expect(result.depth).toBe(7);
    // One call per half at each level the bad email is in.
    expect(result.calls).toBe(14);
  });

  it("isolates several bad emails in different halves", async () => {
    const sender = new MockBatchEmailSender();
    const emails = batch(10, [0, 9]);

    const result = await bisectRejectedBatch(emails, ROOT_REJECTION, sender, options());

    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(result.rejected.map((r) => r.index).sort((a, b) => a - b)).toEqual([0, 9]);
    expect(result.messageIds.filter((id) => id !== null)).toHaveLength(8);
  });

  it("fails a single-email batch without another call", async () => {
    const sender = new MockBatchEmailSender();

    const result = await bisectRejectedBatch(batch(1, [0]), ROOT_REJECTION, sender, options());

    expect(sender.calls).toHaveLength(0);
    expect(result).toMatchObject({ kind: "resolved", rejected: [{ index: 0, status: 422 }] });
  });

  it("gives every node its own derived key, so no two payloads share one", async () => {
    const sender = new MockBatchEmailSender();

    await bisectRejectedBatch(batch(8, [5]), ROOT_REJECTION, sender, options());

    const keys = sender.calls.map((c) => c.idempotencyKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual([
      "ecx/c/chunk-k-b1-L",
      "ecx/c/chunk-k-b1-R",
      // Position 5 is in R (4-7), then RL (4-5); depth first, so RL's halves before RR.
      "ecx/c/chunk-k-b2-RL",
      "ecx/c/chunk-k-b3-RLL",
      "ecx/c/chunk-k-b3-RLR",
      "ecx/c/chunk-k-b2-RR",
    ]);
  });

  it("repeating the bisection replays the accepted halves instead of sending them twice", async () => {
    const sender = new MockBatchEmailSender();
    const emails = batch(16, [3]);

    const first = await bisectRejectedBatch(emails, ROOT_REJECTION, sender, options());
    const second = await bisectRejectedBatch(emails, ROOT_REJECTION, sender, options());

    expect(first.kind).toBe("resolved");
    expect(second).toEqual(first);
    // Same keys and same payloads: the mock replays rather than raising a 409.
    expect(sender.calls.every((c) => c.result.kind !== "needs-review")).toBe(true);
  });

  it("marks every email of a node FAILED when it hits the depth cap", async () => {
    const sender = new MockBatchEmailSender();

    const result = await bisectRejectedBatch(batch(8, [2]), ROOT_REJECTION, sender, options(fakeTime(), { maxDepth: 1 }));

    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    // Root split once; the left half (0-3) was rejected at depth 1 and cannot split again.
    expect(result.rejected.map((r) => r.index)).toEqual([0, 1, 2, 3]);
    expect(result.rejected.every((r) => r.reason === "BISECT_DEPTH_EXCEEDED")).toBe(true);
    expect(result.messageIds.slice(4).every((id) => id !== null)).toBe(true);
  });

  it("waits out a 429 on a sub-batch and carries on", async () => {
    const rateLimited: BatchSendResult = { kind: "rate-limited", retryAfterSeconds: 2 };
    const sender = new MockBatchEmailSender({ script: [rateLimited] });
    const time = fakeTime();

    const result = await bisectRejectedBatch(batch(4, [1]), ROOT_REJECTION, sender, options(time));

    expect(result.kind).toBe("resolved");
    expect(time.slept).toContain(2000);
    // The rate-limited node was sent again under the same key.
    expect(sender.calls[0]!.idempotencyKey).toBe(sender.calls[1]!.idempotencyKey);
  });

  it.each<[string, BatchSendResult]>([
    ["unavailable", { kind: "unavailable", status: 503, message: "down" }],
    ["unauthorized", { kind: "unauthorized", status: 401, message: "bad key" }],
    ["needs-review", { kind: "needs-review", status: 409, message: "key reused" }],
  ])("stops on %s and reports it as the cause", async (_name, stop) => {
    const sender = new MockBatchEmailSender({ script: [stop] });

    const result = await bisectRejectedBatch(batch(4, [1]), ROOT_REJECTION, sender, options());

    expect(result).toMatchObject({ kind: "aborted", cause: stop, budgetExhausted: false, calls: 1 });
  });

  it("stops before starting a call that could outlive the time budget", async () => {
    const sender = new MockBatchEmailSender();
    const time = fakeTime();

    // Room for no call at all: one would need BATCH_TIMEOUT_MS before the deadline.
    const result = await bisectRejectedBatch(
      batch(4, [1]),
      ROOT_REJECTION,
      sender,
      options(time, { deadlineMs: time.now() + RESEND_LIMITS.BATCH_TIMEOUT_MS - 1 })
    );

    expect(sender.calls).toHaveLength(0);
    expect(result).toMatchObject({ kind: "aborted", budgetExhausted: true, cause: { kind: "unavailable" } });
  });

  it("gives up on a 429 whose wait would run past the budget, returning the 429", async () => {
    const sender = new MockBatchEmailSender({ script: [{ kind: "rate-limited", retryAfterSeconds: 60 }] });
    const time = fakeTime();

    const result = await bisectRejectedBatch(
      batch(4, [1]),
      ROOT_REJECTION,
      sender,
      options(time, { deadlineMs: time.now() + RESEND_LIMITS.BATCH_TIMEOUT_MS + 10_000 })
    );

    expect(result).toMatchObject({ kind: "aborted", budgetExhausted: true, cause: { kind: "rate-limited" } });
  });

  it("paces sub-batch calls by the spacing", async () => {
    const sender = new MockBatchEmailSender();
    const time = fakeTime();

    await bisectRejectedBatch(batch(4, [1]), ROOT_REJECTION, sender, options(time, { spacingMs: 500 }));

    expect(time.slept.length).toBe(sender.calls.length);
    expect(time.slept.every((ms) => ms === 500)).toBe(true);
  });
});
