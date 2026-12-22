import { describe, expect, it } from "vitest";
import type { OutgoingTestEmail } from "../../../src/services/campaigns/ports.js";
import { createTestEmailSender, MockTestEmailSender } from "../../../src/services/email/test-sender.js";

const email = (idempotencyKey: string): OutgoingTestEmail => ({
  from: '"ECX 7.0 Team" <noreply@ecx.com.ng>',
  to: "tester@ecx.test",
  subject: "Hello",
  html: "<p>Hi</p>",
  text: "Hi",
  headers: {},
  tags: [],
  idempotencyKey,
});

describe("createTestEmailSender", () => {
  it("is the mock when EMAIL_PROVIDER is mock, so test sends leave the machine only on resend", () => {
    expect(createTestEmailSender("mock")).toBeInstanceOf(MockTestEmailSender);
    expect(createTestEmailSender("resend")).not.toBeInstanceOf(MockTestEmailSender);
  });
});

describe("MockTestEmailSender", () => {
  it("records the email and returns a message ID stable per idempotency key", async () => {
    const sender = new MockTestEmailSender();

    const a = await sender.send(email("key-1"));
    const again = await sender.send(email("key-1"));
    const b = await sender.send(email("key-2"));

    expect(a.messageId).toMatch(/^mock_test_[0-9a-f]{24}$/);
    expect(again.messageId).toBe(a.messageId);
    expect(b.messageId).not.toBe(a.messageId);
    expect(sender.sent.map((e) => e.idempotencyKey)).toEqual(["key-1", "key-1", "key-2"]);
  });
});
