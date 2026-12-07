import { describe, expect, it, vi } from "vitest";
import {
  chunkIdempotencyKey,
  classifyBatchResponse,
  createResendBatchSender,
  parseRetryAfterSeconds,
} from "../../../src/services/email/batch-adapter.js";
import {
  createResendClient,
  type RawBatchResponse,
} from "../../../src/services/email/resend-client.js";
import type { ResendBatchEmailItem } from "../../../src/services/email/types.js";

const item = (
  to: string,
  extra: Partial<ResendBatchEmailItem> = {},
): ResendBatchEmailItem => ({
  from: "ECX 7.0 Team <noreply@ecx.com.ng>",
  to: [to],
  subject: "Hello",
  html: "<p>Hello</p>",
  text: "Hello",
  headers: {
    "List-Unsubscribe": "<https://x/u>",
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  },
  tags: [{ name: "campaign_id", value: "c1" }],
  ...extra,
});

const http = (
  status: number,
  body: unknown,
  retryAfter: string | null = null,
): RawBatchResponse => ({
  transport: "http",
  status,
  retryAfter,
  body,
});

const json = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) => new Response(JSON.stringify(body), { status, headers });

describe("chunkIdempotencyKey", () => {
  it("builds the chunk key", () => {
    expect(chunkIdempotencyKey("c", "k")).toBe("ecx/c/chunk-k");
  });

  it("builds one distinct key per bisection node", () => {
    expect(chunkIdempotencyKey("c", "k", "L")).toBe("ecx/c/chunk-k-b1-L");
    expect(chunkIdempotencyKey("c", "k", "R")).toBe("ecx/c/chunk-k-b1-R");
    expect(chunkIdempotencyKey("c", "k", "LR")).toBe("ecx/c/chunk-k-b2-LR");
  });

  it("refuses a path that is not L/R", () => {
    expect(() => chunkIdempotencyKey("c", "k", "X")).toThrow(RangeError);
  });
});

describe("classifyBatchResponse", () => {
  it("returns message IDs in input order", () => {
    expect(
      classifyBatchResponse(http(200, { data: [{ id: "a" }, { id: "b" }] }), 2),
    ).toEqual({
      kind: "sent",
      messageIds: ["a", "b"],
    });
  });

  it("sends a success whose IDs do not line up to review", () => {
    expect(
      classifyBatchResponse(http(200, { data: [{ id: "a" }] }), 2).kind,
    ).toBe("needs-review");
    expect(
      classifyBatchResponse(http(200, { data: [{ id: "" }] }), 1).kind,
    ).toBe("needs-review");
    expect(classifyBatchResponse(http(200, null), 1).kind).toBe("needs-review");
  });

  it.each([400, 413, 422])("treats %i as a whole-batch rejection", (status) => {
    expect(
      classifyBatchResponse(http(status, { message: "bad to" }), 1),
    ).toEqual({
      kind: "rejected",
      status,
      message: "bad to",
    });
  });

  it.each([401, 403])("treats %i as unauthorized", (status) => {
    expect(classifyBatchResponse(http(status, {}), 1)).toMatchObject({
      kind: "unauthorized",
      status,
    });
  });

  it("treats 429 as rate limited and honours Retry-After", () => {
    expect(classifyBatchResponse(http(429, {}, "7"), 1)).toEqual({
      kind: "rate-limited",
      retryAfterSeconds: 7,
    });
  });

  it("treats a concurrent same-key request as retryable", () => {
    const raw = http(409, {
      name: "concurrent_idempotent_requests",
      message: "in progress",
    });
    expect(classifyBatchResponse(raw, 1)).toMatchObject({
      kind: "unavailable",
      status: 409,
    });
  });

  it("treats any other 409 as needs-review", () => {
    const raw = http(409, {
      name: "invalid_idempotent_request",
      message: "payload differs",
    });
    expect(classifyBatchResponse(raw, 1)).toMatchObject({
      kind: "needs-review",
      status: 409,
    });
  });

  it.each([500, 502, 503, 404])("treats %i as unavailable", (status) => {
    expect(classifyBatchResponse(http(status, "<html>"), 1)).toMatchObject({
      kind: "unavailable",
      status,
    });
  });

  it("treats a timeout and a network failure as unavailable with no status", () => {
    expect(
      classifyBatchResponse({ transport: "timeout", message: "x" }, 1),
    ).toMatchObject({
      kind: "unavailable",
      status: null,
    });
    expect(
      classifyBatchResponse({ transport: "network", message: "x" }, 1),
    ).toMatchObject({
      kind: "unavailable",
      status: null,
    });
  });
});

describe("parseRetryAfterSeconds", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");

  it("reads delta-seconds and rounds up", () => {
    expect(parseRetryAfterSeconds("3", now)).toBe(3);
    expect(parseRetryAfterSeconds("1.2", now)).toBe(2);
  });

  it("reads an HTTP-date", () => {
    expect(parseRetryAfterSeconds("Wed, 02 Dec 2026 12:00:05 GMT", now)).toBe(
      5,
    );
  });

  it("falls back on a missing or unreadable value", () => {
    expect(parseRetryAfterSeconds(null, now)).toBe(1);
    expect(parseRetryAfterSeconds("soon", now)).toBe(1);
  });

  it("clamps to [1, 60]", () => {
    expect(parseRetryAfterSeconds("0", now)).toBe(1);
    expect(parseRetryAfterSeconds("3600", now)).toBe(60);
  });
});

describe("Resend batch sender over HTTP", () => {
  it("POSTs the batch with the idempotency key and REST field names", async () => {
    const fetchFake = vi.fn<typeof fetch>(async () =>
      json(200, { data: [{ id: "id-1" }] }),
    );
    const sender = createResendBatchSender(
      createResendClient({ apiKey: "re_x", fetch: fetchFake }),
    );

    await expect(
      sender.sendBatch(
        [item("a@x.com", { replyTo: "chair@ecx.com.ng" })],
        "ecx/c/chunk-k",
      ),
    ).resolves.toEqual({ kind: "sent", messageIds: ["id-1"] });

    const [url, init] = fetchFake.mock.calls[0]!;
    expect(url).toBe("https://api.resend.com/emails/batch");
    const headers = new Headers(init!.headers);
    expect(headers.get("Idempotency-Key")).toBe("ecx/c/chunk-k");
    expect(headers.get("Authorization")).toBe("Bearer re_x");
    const [sent] = JSON.parse(String(init!.body));
    expect(sent.reply_to).toBe("chair@ecx.com.ng");
    expect(sent).not.toHaveProperty("replyTo");
  });

  it("reads Retry-After from a real 429 response", async () => {
    const fetchFake = vi.fn<typeof fetch>(async () =>
      json(
        429,
        { name: "rate_limit_exceeded", message: "Too many" },
        { "Retry-After": "4" },
      ),
    );
    const sender = createResendBatchSender(
      createResendClient({ apiKey: "re_x", fetch: fetchFake }),
    );
    await expect(sender.sendBatch([item("a@x.com")], "k")).resolves.toEqual({
      kind: "rate-limited",
      retryAfterSeconds: 4,
    });
  });

  it("times out a request that never answers", async () => {
    const hang = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener("abort", () =>
            reject(init!.signal!.reason),
          );
        }),
    );
    const sender = createResendBatchSender(
      createResendClient({ apiKey: "re_x", fetch: hang, timeoutMs: 20 }),
    );
    const result = await sender.sendBatch([item("a@x.com")], "k");
    expect(result).toMatchObject({ kind: "unavailable", status: null });
    expect(result.kind === "unavailable" && result.message).toMatch(
      /did not respond in time/,
    );
  });

  it("reports a thrown fetch as a network failure", async () => {
    const fetchFake = vi.fn<typeof fetch>(async () =>
      Promise.reject(new TypeError("fetch failed")),
    );
    const sender = createResendBatchSender(
      createResendClient({ apiKey: "re_x", fetch: fetchFake }),
    );
    const result = await sender.sendBatch([item("a@x.com")], "k");
    expect(result.kind === "unavailable" && result.message).toMatch(
      /could not be reached/,
    );
  });

  it("refuses an empty or oversized batch without making a request", async () => {
    const fetchFake = vi.fn<typeof fetch>();
    const sender = createResendBatchSender(
      createResendClient({ apiKey: "re_x", fetch: fetchFake }),
    );
    await expect(sender.sendBatch([], "k")).rejects.toThrow(RangeError);
    const tooMany = Array.from({ length: 101 }, (_, i) => item(`u${i}@x.com`));
    await expect(sender.sendBatch(tooMany, "k")).rejects.toThrow(RangeError);
    expect(fetchFake).not.toHaveBeenCalled();
  });
});
