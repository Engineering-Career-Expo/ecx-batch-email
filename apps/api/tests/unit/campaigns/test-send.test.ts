import { describe, expect, it } from "vitest";
import { formatSender, testSendIdempotencyKey } from "../../../src/services/campaigns/test-send.js";

describe("formatSender", () => {
  // "." is an RFC 5322 special: the default sender name is invalid unquoted.
  it("quotes the display name", () => {
    expect(formatSender("ECX 7.0 Team", "noreply@ecx.com.ng")).toBe('"ECX 7.0 Team" <noreply@ecx.com.ng>');
  });

  it("escapes quotes and backslashes inside the name", () => {
    expect(formatSender('ECX "Ops" \\ Team', "a@b.ng")).toBe('"ECX \\"Ops\\" \\\\ Team" <a@b.ng>');
  });

  it("folds line breaks so the name cannot inject a header", () => {
    expect(formatSender("ECX\r\nBcc: x@y.z", "a@b.ng")).toBe('"ECX Bcc: x@y.z" <a@b.ng>');
  });

  it("falls back to the bare address for an empty name", () => {
    expect(formatSender("  ", "a@b.ng")).toBe("a@b.ng");
  });
});

describe("testSendIdempotencyKey", () => {
  const base = {
    campaignId: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    templateVersionId: "v1",
    userId: "u1",
    requestId: "r1",
  };

  it("is stable for a retried request", () => {
    expect(testSendIdempotencyKey(base)).toBe(testSendIdempotencyKey({ ...base }));
  });

  it("differs per user, so a reused request id cannot replay someone else's send", () => {
    expect(testSendIdempotencyKey(base)).not.toBe(testSendIdempotencyKey({ ...base, userId: "u2" }));
  });

  it("differs per template version, so testing a revised template sends a new email", () => {
    expect(testSendIdempotencyKey(base)).not.toBe(testSendIdempotencyKey({ ...base, templateVersionId: "v2" }));
  });

  it("differs per request", () => {
    expect(testSendIdempotencyKey(base)).not.toBe(testSendIdempotencyKey({ ...base, requestId: "r2" }));
  });

  it("cannot be forged by moving text across a field boundary", () => {
    const a = testSendIdempotencyKey({ ...base, userId: "u1\nv2", templateVersionId: "v1" });
    const b = testSendIdempotencyKey({ ...base, userId: "u1", templateVersionId: "v2\nv1" });
    expect(a).not.toBe(b);
  });

  it("stays short and well-formed whatever the client-supplied request id is", () => {
    const key = testSendIdempotencyKey({ ...base, requestId: "x".repeat(10_000) + "\n\u0000" });
    expect(key).toMatch(new RegExp(`^ecx/${base.campaignId}/test-[0-9a-f]{32}$`));
    expect(key.length).toBeLessThanOrEqual(256);
  });
});
