import { randomUUID } from "node:crypto";
import type { Express, RequestHandler } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "../../src/config/env.js";
import { db } from "../../src/db/index.js";
import { verifyUnsubscribeToken } from "../../src/lib/tokens.js";
import {
  TestEmailProviderError,
  type OutgoingTestEmail,
  type TestEmailSender,
} from "../../src/services/campaigns/ports.js";
import { testSendIdempotencyKey } from "../../src/services/campaigns/test-send.js";
import { createControlPlaneFixtures } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";

const available = await databaseAvailable();
const f = createControlPlaneFixtures("test-send");
const { ids, principals } = f;

const testSend = (app: Express, campaignId: string, who: "admin" | "lead" = "admin") =>
  request(app).post(`/api/v1/campaigns/${campaignId}/test-send`).set("authorization", f.bearer(who));

const dispatch = (app: Express, campaignId: string) =>
  request(app).post(`/api/v1/campaigns/${campaignId}/dispatch`).set("authorization", f.bearer("admin"));

function recordingSender(impl?: (email: OutgoingTestEmail) => Promise<{ messageId: string }>) {
  const sent: OutgoingTestEmail[] = [];
  const sender: TestEmailSender = {
    send: vi.fn(async (email: OutgoingTestEmail) => {
      sent.push(email);
      return impl ? impl(email) : { messageId: `re_${sent.length}` };
    }),
  };
  return { sender, sent };
}

describe.skipIf(!available)("POST /api/v1/campaigns/:id/test-send", () => {
  beforeAll(() =>
    f.setup({
      v1: {
        // {{first_name}} and {{full_name}} are derived by services/templates
        // from campaign_recipients.recipient_name. The merge_data column of the
        // same name does NOT win: system variables are applied last, exactly as
        // in a real send, so a test send cannot flatter a template.
        subject: "Hi {{first_name}} & {{full_name}}",
        html: '<p>Hi {{first_name}}</p><p>{{note}}</p><a href="{{unsubscribe_url}}">Unsubscribe</a>',
      },
    })
  );
  afterAll(() => f.teardown());

  it("sends one rendered sample to the caller, with a working but harmless unsubscribe link, and records it", async () => {
    const { sender, sent } = recordingSender();
    const { app, deps } = f.harness({ testSender: sender });
    const campaign = await f.createCampaign({ recipients: 3 });
    // Untrusted spreadsheet data: markup, and a column trying to replace the link.
    await f.sql`
      update campaign_recipients
      set merge_data = merge_data || ${f.sql.json({ note: "<script>x</script>", unsubscribe_url: "https://evil.example" })}
      where campaign_id = ${campaign.id} and position = 1
    `;

    const res = await testSend(app, campaign.id).set("x-request-id", "req-123");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      campaignId: campaign.id,
      messageId: "re_1",
      sentTo: principals.admin.email,
      testedTemplateVersionId: ids.v1,
      usedSampleRecipient: true,
      sentAt: expect.any(String),
    });

    expect(sent).toHaveLength(1);
    const email = sent[0]!;
    expect(email.to).toBe(principals.admin.email);
    expect(email.from).toBe('"ECX 7.0 Team" <noreply@ecx.com.ng>');
    expect(email).not.toHaveProperty("replyTo");
    // "Recipient 1" splits into first "Recipient", last "1"; merge_data's
    // first_name ("First1") is overridden, as it is for real recipients.
    expect(email.subject).toBe("[TEST] Hi Recipient & Recipient 1");
    expect(email.html).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(email.html).not.toContain("evil.example");
    expect(email.text).toContain("Hi Recipient");
    expect(email.idempotencyKey).toBe(
      testSendIdempotencyKey({ campaignId: campaign.id, templateVersionId: ids.v1, userId: principals.admin.id, requestId: "req-123" })
    );
    expect(email.tags).toEqual([
      { name: "campaign_id", value: campaign.id },
      { name: "test", value: "true" },
    ]);

    // Real link format and headers, but bound to the tester, never to a recipient.
    const listUnsubscribe = email.headers["List-Unsubscribe"]!;
    const url = new URL(listUnsubscribe.slice(1, -1));
    expect(`${url.origin}${url.pathname}`).toBe(`${env.APP_BASE_URL}/api/v1/unsubscribe`);
    expect(verifyUnsubscribeToken(url.searchParams.get("token")!)).toEqual({
      campaignId: campaign.id,
      recipientId: principals.admin.id,
    });
    expect(email.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");

    // Recorded on the campaign row, for the version that was rendered.
    const recorded = await f.testSendOf(campaign.id);
    expect(recorded).toMatchObject({ test_sent_by: principals.admin.id, test_template_version_id: ids.v1 });
    expect(recorded!.test_sent_at).toBeInstanceOf(Date);
    expect(res.body.sentAt).toBe(recorded!.test_sent_at!.toISOString());
  });

  it("sends from the campaign's own sender, with its reply-to", async () => {
    const { sender, sent } = recordingSender();
    const { app } = f.harness({ testSender: sender });
    const campaign = await f.createCampaign({
      sender: { fromName: "ECX Interviews", fromEmail: "interviews@ecx.com.ng", replyToEmail: "desk@ecx.com.ng" },
    });

    expect((await testSend(app, campaign.id)).status).toBe(200);
    expect(sent[0]).toMatchObject({ from: '"ECX Interviews" <interviews@ecx.com.ng>', replyTo: "desk@ecx.com.ng" });
  });

  it("falls back to the track's reply-to, unless the campaign sets its own", async () => {
    const { sender, sent } = recordingSender();
    const { app } = f.harness({ testSender: sender });
    await f.sql`update tracks set default_reply_to = 'track@ecx.com.ng' where id = ${ids.trackB}`;
    const inherits = await f.createCampaign({ trackId: ids.trackB });
    const overrides = await f.createCampaign({ trackId: ids.trackB, sender: { replyToEmail: "own@ecx.com.ng" } });

    expect((await testSend(app, inherits.id)).status).toBe(200);
    expect((await testSend(app, overrides.id)).status).toBe(200);
    expect(sent.map((email) => email.replyTo)).toEqual(["track@ecx.com.ng", "own@ecx.com.ng"]);
  });

  it("overwrites an earlier test with the latest tester and version", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign();
    expect((await testSend(app, campaign.id, "lead")).status).toBe(200);
    const first = (await f.testSendOf(campaign.id))!;

    await f.sql`update campaigns set template_version_id = ${ids.v2} where id = ${campaign.id}`;
    expect((await testSend(app, campaign.id)).status).toBe(200);

    const second = (await f.testSendOf(campaign.id))!;
    expect(second).toMatchObject({ test_sent_by: principals.admin.id, test_template_version_id: ids.v2 });
    expect(second.test_sent_at!.getTime()).toBeGreaterThanOrEqual(first.test_sent_at!.getTime());
  });

  it("uses a new idempotency key once the template is revised, even with the same request id", async () => {
    const { sender, sent } = recordingSender();
    const { app } = f.harness({ testSender: sender });
    const campaign = await f.createCampaign();

    expect((await testSend(app, campaign.id).set("x-request-id", "same-id")).status).toBe(200);
    await f.sql`update campaigns set template_version_id = ${ids.v2} where id = ${campaign.id}`;
    expect((await testSend(app, campaign.id).set("x-request-id", "same-id")).status).toBe(200);

    expect(sent).toHaveLength(2);
    expect(sent[0]!.idempotencyKey).not.toBe(sent[1]!.idempotencyKey);
    expect(sent[1]!.subject).toBe("[TEST] Hello Recipient 1");
  });

  it("always sends to the caller, whatever the body says", async () => {
    const { sender, sent } = recordingSender();
    const { app } = f.harness({ testSender: sender });
    const campaign = await f.createCampaign();

    const res = await testSend(app, campaign.id, "lead").send({ to: "victim@example.com" });

    expect(res.status).toBe(200);
    expect(sent.map((e) => e.to)).toEqual([principals.lead.email]);
  });

  it("unlocks dispatch for the tested version only", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign();

    expect((await dispatch(app, campaign.id)).body.error.details.reason).toBe("TEST_SEND_REQUIRED");
    expect((await testSend(app, campaign.id)).status).toBe(200);

    // The template is revised after the test: the lock resets.
    await f.sql`update campaigns set template_version_id = ${ids.v2} where id = ${campaign.id}`;
    expect((await dispatch(app, campaign.id)).body.error.details.reason).toBe("TEST_SEND_REQUIRED");

    expect((await testSend(app, campaign.id)).body.testedTemplateVersionId).toBe(ids.v2);
    expect((await dispatch(app, campaign.id)).status).toBe(202);
  });

  it("samples the first PENDING recipient in file order", async () => {
    const { sender, sent } = recordingSender();
    const { app } = f.harness({ testSender: sender });
    const campaign = await f.createCampaign({ recipients: 3 });
    await f.sql`update campaign_recipients set status = 'SUPPRESSED' where campaign_id = ${campaign.id} and position = 1`;

    expect((await testSend(app, campaign.id)).status).toBe(200);
    expect(sent[0]!.subject).toBe("[TEST] Hi Recipient & Recipient 2");
  });

  it("still sends when there are no recipients yet, rendering missing variables empty", async () => {
    const { sender, sent } = recordingSender();
    const { app } = f.harness({ testSender: sender });
    const campaign = await f.createCampaign({ recipients: 0 });

    const res = await testSend(app, campaign.id);

    expect(res.status).toBe(200);
    expect(res.body.usedSampleRecipient).toBe(false);
    // One space, not two: the renderer collapses whitespace in subjects, so the
    // gap left by the two empty variables closes up.
    expect(sent[0]!.subject).toBe("[TEST] Hi &");
  });

  it("refuses a campaign that is not DRAFT, without sending", async () => {
    const { sender } = recordingSender();
    const { app } = f.harness({ testSender: sender });
    const campaign = await f.createCampaign({ status: "SENDING" });

    const res = await testSend(app, campaign.id);

    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: "INVALID_STATUS", status: "SENDING" });
    expect(sender.send).not.toHaveBeenCalled();
  });

  it("validates the id and enforces track scope before sending", async () => {
    const { sender } = recordingSender();
    const { app } = f.harness({ testSender: sender });
    const foreign = await f.createCampaign({ trackId: ids.trackB });

    expect((await request(app).post("/api/v1/campaigns/nope/test-send").set("authorization", f.bearer("admin"))).status).toBe(400);
    expect((await request(app).post(`/api/v1/campaigns/${foreign.id}/test-send`)).status).toBe(401);
    expect((await testSend(app, foreign.id, "lead")).status).toBe(403);
    expect((await testSend(app, randomUUID())).status).toBe(404);
    expect(sender.send).not.toHaveBeenCalled();
  });

  it("mounts the test-send limiter after authorization, keyed on the user", async () => {
    const seen: (string | undefined)[] = [];
    const limiter: RequestHandler = (req, res) => {
      seen.push(req.user?.id);
      res.status(429).json({ error: { code: "RATE_LIMITED" } });
    };
    const { app } = f.harness({}, { testSendLimiter: limiter });
    const own = await f.createCampaign({ trackId: ids.trackA });
    const foreign = await f.createCampaign({ trackId: ids.trackB });

    expect((await testSend(app, foreign.id, "lead")).status).toBe(403);
    expect((await testSend(app, own.id, "lead")).status).toBe(429);
    expect(seen).toEqual([principals.lead.id]);
  });

  it("reports a malformed template as 422 without sending", async () => {
    const { sender } = recordingSender();
    const { app } = f.harness({ testSender: sender });
    const broken = randomUUID();
    await f.sql`
      insert into template_versions (id, template_id, version_number, subject, mjml_content, compiled_html)
      values (${broken}, ${ids.template}, 3, 'ok', '<mjml></mjml>', '<p>{{#each}}</p>')
    `;
    const campaign = await f.createCampaign({ versionId: broken });

    const res = await testSend(app, campaign.id);

    expect(res.status).toBe(422);
    // No `part`: renderChunk renders subject and body behind one call, so which
    // half failed is not recoverable. Nothing consumes that field.
    expect(res.body.error.details).toEqual({ reason: "TEMPLATE_RENDER_FAILED" });
    expect(sender.send).not.toHaveBeenCalled();
  });

  it("maps a provider rejection to 422 and records nothing", async () => {
    const { sender } = recordingSender(async () => {
      throw new TestEmailProviderError("The from address is not verified", 403);
    });
    const { app } = f.harness({ testSender: sender });
    const campaign = await f.createCampaign();

    const res = await testSend(app, campaign.id);

    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual({ reason: "PROVIDER_REJECTED", providerStatus: 403 });
    expect(res.body.error.message).toContain("The from address is not verified");
    expect(await f.testSendOf(campaign.id)).toEqual({ test_sent_at: null, test_sent_by: null, test_template_version_id: null });
  });

  it("maps provider unavailability to 502 and records nothing", async () => {
    for (const providerStatus of [500, 429, null]) {
      const { sender } = recordingSender(async () => {
        throw new TestEmailProviderError("down", providerStatus);
      });
      const { app } = f.harness({ testSender: sender });
      const campaign = await f.createCampaign();

      const res = await testSend(app, campaign.id);

      expect(res.status).toBe(502);
      expect(res.body.error.details).toEqual({ reason: "PROVIDER_UNAVAILABLE", providerStatus });
      expect(await f.testSendOf(campaign.id)).toEqual({ test_sent_at: null, test_sent_by: null, test_template_version_id: null });
    }
  });

  it("says so when the email went out but could not be recorded", async () => {
    // The database fails only for the write that records the test send.
    const failingWrites = new Proxy(db, {
      get(target, key) {
        if (key === "update") return () => { throw new Error("ECONNREFUSED"); };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { app } = f.harness({ db: failingWrites });
    const campaign = await f.createCampaign();

    const res = await testSend(app, campaign.id);

    expect(res.status).toBe(503);
    expect(res.body.error.details).toEqual({ reason: "TEST_SEND_NOT_RECORDED", messageId: "re_test" });
    expect((await f.testSendOf(campaign.id))!.test_sent_at).toBeNull();
  });
});
