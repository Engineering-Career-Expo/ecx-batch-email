import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseResendEvent } from "../../../src/services/webhooks/resend-event.js";

const campaignId = randomUUID();
const recipientId = randomUUID();

/** The documented Resend shape (webhooks/emails/bounced). */
const bounced = (data: Record<string, unknown> = {}) => ({
  type: "email.bounced",
  created_at: "2026-11-22T23:41:12.126Z",
  data: {
    email_id: "56761188-7520-42d8-8898-ff6fc54ce618",
    to: ["delivered@resend.dev"],
    bounce: { message: "...", subType: "Suppressed", type: "Permanent" },
    tags: { campaign_id: campaignId, recipient_id: recipientId },
    ...data,
  },
});

const ok = (payload: unknown) => {
  const result = parseResendEvent(payload);
  if (!result.ok) throw new Error(`expected ok, got: ${result.reason}`);
  return result.event;
};

describe("parseResendEvent", () => {
  it("reads the documented payload", () => {
    expect(ok(bounced())).toEqual({
      type: "email.bounced",
      emailId: "56761188-7520-42d8-8898-ff6fc54ce618",
      to: ["delivered@resend.dev"],
      campaignId,
      recipientId,
      isTest: false,
      bounce: { type: "Permanent", subType: "Suppressed" },
      providerEventAt: new Date("2026-11-22T23:41:12.126Z"),
      tagIssues: [],
    });
  });

  it("also accepts tags in the send API's array form", () => {
    const event = ok(bounced({ tags: [{ name: "campaign_id", value: campaignId }, { name: "recipient_id", value: recipientId }] }));
    expect([event.campaignId, event.recipientId]).toEqual([campaignId, recipientId]);
  });

  it("detects test sends", () => {
    expect(ok(bounced({ tags: { campaign_id: campaignId, test: "true" } })).isTest).toBe(true);
  });

  // A non-UUID reaching a uuid column raises 22P02, a 500, and endless redelivery.
  it("drops a tag that is not a UUID instead of passing it to the database", () => {
    const event = ok(bounced({ tags: { campaign_id: "not-a-uuid", recipient_id: recipientId } }));
    expect(event.campaignId).toBeNull();
    expect(event.recipientId).toBeNull();
    expect(event.tagIssues).toContain("campaign_id is not a UUID");
    // The email_id fallback is still available.
    expect(event.emailId).not.toBeNull();
  });

  it("does not trust half a tag pair", () => {
    const event = ok(bounced({ tags: { recipient_id: recipientId } }));
    expect(event.recipientId).toBeNull();
    expect(event.tagIssues).toContain("recipient_id without campaign_id");
  });

  it("tolerates missing tags, bounce, recipients and timestamp", () => {
    const event = ok({ type: "email.delivered", data: {} });
    expect(event).toMatchObject({
      emailId: null,
      to: [],
      campaignId: null,
      recipientId: null,
      bounce: null,
      providerEventAt: null,
    });
  });

  it("ignores an unparseable timestamp rather than rejecting the event", () => {
    expect(ok({ ...bounced(), created_at: "yesterday" }).providerEventAt).toBeNull();
  });

  it("accepts a single address in `to`", () => {
    expect(ok(bounced({ to: "one@example.com" })).to).toEqual(["one@example.com"]);
  });

  it("keeps unknown event types for the state machine to ignore", () => {
    expect(ok({ type: "email.opened", data: {} }).type).toBe("email.opened");
  });

  it("rejects payloads without a type or data, keeping the type when there is one", () => {
    expect(parseResendEvent({ type: "email.bounced" })).toMatchObject({ ok: false, type: "email.bounced" });
    expect(parseResendEvent({ data: {} })).toMatchObject({ ok: false, type: null });
    for (const junk of [null, "text", 42, []]) {
      expect(parseResendEvent(junk).ok).toBe(false);
    }
  });
});
