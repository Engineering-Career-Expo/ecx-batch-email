import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseFailureCallback } from "../../../src/services/queue/chunk-failed.js";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const raw = (value: unknown) => Buffer.from(JSON.stringify(value));

describe("parseFailureCallback", () => {
  const campaignId = randomUUID();
  const chunkId = randomUUID();
  const sourceBody = b64(JSON.stringify({ campaignId, chunkId }));

  it("decodes the original message and the last response", () => {
    const parsed = parseFailureCallback(
      raw({
        status: 503,
        body: b64('{"result":"provider-unavailable"}'),
        retried: 3,
        maxRetries: 3,
        dlqId: "d1",
        sourceMessageId: "msg_1",
        sourceBody,
        extraFieldQStashAddsLater: true,
      })
    );

    expect(parsed).toEqual({
      ok: true,
      failure: {
        campaignId,
        chunkId,
        sourceMessageId: "msg_1",
        lastStatus: 503,
        lastResponse: '{"result":"provider-unavailable"}',
        retried: 3,
        dlqId: "d1",
      },
    });
  });

  it("tolerates a minimal callback", () => {
    const parsed = parseFailureCallback(raw({ sourceBody }));
    expect(parsed).toMatchObject({
      ok: true,
      failure: { sourceMessageId: undefined, lastStatus: null, lastResponse: null, retried: null, dlqId: null },
    });
  });

  it("trims a long response so it cannot flood last_error", () => {
    const parsed = parseFailureCallback(raw({ sourceBody, body: b64("x".repeat(2000)) }));
    expect(parsed.ok && parsed.failure.lastResponse).toHaveLength(503);
  });

  it("treats an empty response body as none", () => {
    const parsed = parseFailureCallback(raw({ sourceBody, body: b64("   ") }));
    expect(parsed.ok && parsed.failure.lastResponse).toBeNull();
  });

  it.each([
    [undefined, "CALLBACK_NOT_JSON"],
    [Buffer.from("{"), "CALLBACK_NOT_JSON"],
    [raw({ status: 1 }), "INVALID_CALLBACK"],
    [raw({ sourceBody: b64("<html>") }), "SOURCE_BODY_NOT_JSON"],
    [raw({ sourceBody: b64(JSON.stringify({ campaignId, chunkId: "nope" })) }), "INVALID_SOURCE_BODY"],
  ])("refuses an unreadable callback (%#)", (input, reason) => {
    expect(parseFailureCallback(input)).toMatchObject({ ok: false, reason });
  });
});
