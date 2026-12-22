import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { estimateSeconds } from "../../src/services/campaigns/dispatch.js";
import { createControlPlaneFixtures } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";

const available = await databaseAvailable();
const f = createControlPlaneFixtures("preview");
const { ids } = f;

const preview = (app: Express, campaignId: string, who: "admin" | "lead" = "admin") =>
  request(app).get(`/api/v1/campaigns/${campaignId}/dispatch-preview`).set("authorization", f.bearer(who));

const dispatch = (app: Express, campaignId: string) =>
  request(app).post(`/api/v1/campaigns/${campaignId}/dispatch`).set("authorization", f.bearer("admin"));

const codes = (body: { blockers: { code: string }[] }) => body.blockers.map((b) => b.code);

describe.skipIf(!available)("GET /api/v1/campaigns/:id/dispatch-preview", () => {
  beforeAll(() => f.setup());
  afterAll(() => f.teardown());

  // --- request validation and access ---------------------------------------

  it("rejects a malformed id with 400", async () => {
    const { app } = f.harness();
    const res = await request(app).get("/api/v1/campaigns/not-a-uuid/dispatch-preview").set("authorization", f.bearer("admin"));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: "VALIDATION_FAILED", details: { param: "id" } });
  });

  it("requires a bearer token", async () => {
    const { app } = f.harness();
    expect((await request(app).get(`/api/v1/campaigns/${randomUUID()}/dispatch-preview`)).status).toBe(401);
  });

  it("answers 404 for an unknown campaign", async () => {
    const { app } = f.harness();
    expect((await preview(app, randomUUID())).status).toBe(404);
  });

  it("denies a track lead outside the campaign's track, and lets them preview their own", async () => {
    const { app } = f.harness();
    const foreign = await f.createCampaign({ trackId: ids.trackB });
    const own = await f.createCampaign({ trackId: ids.trackA });

    expect((await preview(app, foreign.id, "lead")).status).toBe(403);
    expect((await preview(app, randomUUID(), "lead")).status).toBe(403);
    expect((await preview(app, own.id, "lead")).status).toBe(200);
  });

  // --- numbers ---------------------------------------------------------------

  it("reports the counts, chunks and estimate for a ready draft, and is never cached", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign({ recipients: 251 });
    await f.suppress(campaign.email(2));
    await f.markTested(campaign.id);

    const res = await preview(app, campaign.id);

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toEqual({
      campaignId: campaign.id,
      status: "DRAFT",
      retryDispatch: false,
      pendingRecipients: 251,
      suppressedCount: 1,
      sendableRecipients: 250,
      chunkSize: 100,
      chunkCount: 3,
      estimatedSeconds: estimateSeconds(3),
      testSentAt: expect.any(String),
      blockers: [],
    });
    expect(Number.isNaN(Date.parse(res.body.testSentAt))).toBe(false);
  });

  it("matches what the real dispatch then plans", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign({ recipients: 205 });
    await f.suppress(campaign.email(7), campaign.email(8));
    await f.markTested(campaign.id);

    const before = (await preview(app, campaign.id)).body;
    const sent = await dispatch(app, campaign.id);

    expect(sent.status).toBe(202);
    expect(sent.body).toMatchObject({
      chunkCount: before.chunkCount,
      recipientCount: before.sendableRecipients,
      suppressedCount: before.suppressedCount,
    });
  });

  it("changes nothing: no chunks are planned and suppressed recipients stay PENDING", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign({ recipients: 3 });
    await f.suppress(campaign.email(1));
    await f.markTested(campaign.id);

    expect((await preview(app, campaign.id)).status).toBe(200);
    expect(await f.campaignStatus(campaign.id)).toBe("DRAFT");
    expect(await f.chunksOf(campaign.id)).toHaveLength(0);
    expect(await f.recipientStatuses(campaign.id)).toEqual({ PENDING: 3 });
  });

  it("ignores suppressions that have been lifted", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign({ recipients: 2 });
    await f.suppress(campaign.email(1));
    await f.sql`update suppression_list set removed_at = now() where email = ${campaign.email(1)}`;
    await f.markTested(campaign.id);

    const res = await preview(app, campaign.id);
    expect(res.body).toMatchObject({ pendingRecipients: 2, suppressedCount: 0, sendableRecipients: 2, chunkCount: 1 });
  });

  // --- blockers --------------------------------------------------------------

  it("asks for a test send, worded exactly as dispatch's 409", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign();

    const res = await preview(app, campaign.id);
    expect(res.body.blockers).toEqual([
      {
        code: "TEST_SEND_REQUIRED",
        message: "Send a test email of the current template version before dispatching.",
        details: { templateVersionId: ids.v1 },
      },
    ]);
    expect(res.body.testSentAt).toBeNull();

    const refused = await dispatch(app, campaign.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe(res.body.blockers[0].message);
    expect(refused.body.error.details).toEqual({ reason: "TEST_SEND_REQUIRED", ...res.body.blockers[0].details });
  });

  it("asks for a new test when the template changed after the test send", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign({ versionId: ids.v1 });
    await f.markTested(campaign.id, ids.v1);
    await f.sql`update campaigns set template_version_id = ${ids.v2} where id = ${campaign.id}`;

    const res = await preview(app, campaign.id);
    expect(res.body.blockers).toEqual([
      {
        code: "TEST_SEND_REQUIRED",
        message: "The template changed after the test send. Send a new test email before dispatching.",
        details: { templateVersionId: ids.v2 },
      },
    ]);
  });

  it("lists every blocker at once, in dispatch's order", async () => {
    const { app, deps } = f.harness();
    deps.settings = {
      ...deps.settings,
      enforceReleaseGate: true,
      dnsReleaseGatePassed: false,
      allowedSenderDomains: ["mail.ecx.com.ng"],
    };
    const campaign = await f.createCampaign({ recipients: 0 });

    const res = await preview(app, campaign.id);
    expect(codes(res.body)).toEqual(["RELEASE_GATE", "SENDER_DOMAIN_NOT_ALLOWED", "TEST_SEND_REQUIRED", "NO_RECIPIENTS"]);
    expect(res.body).toMatchObject({ pendingRecipients: 0, chunkCount: 0, estimatedSeconds: 0 });
  });

  it("checks the campaign's own from address, not the default, as dispatch does", async () => {
    const { app, deps } = f.harness();
    const campaign = await f.createCampaign({ sender: { fromEmail: "desk@mail.ecx.com.ng" } });
    await f.markTested(campaign.id);
    expect(codes((await preview(app, campaign.id)).body)).toEqual(["SENDER_DOMAIN_NOT_ALLOWED"]);

    deps.settings = { ...deps.settings, allowedSenderDomains: ["mail.ecx.com.ng"] };
    expect(codes((await preview(app, campaign.id)).body)).toEqual([]);
  });

  it("reports NO_SENDABLE_RECIPIENTS when every pending recipient is suppressed", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign({ recipients: 3 });
    await f.suppress(campaign.email(1), campaign.email(2), campaign.email(3));
    await f.markTested(campaign.id);

    const res = await preview(app, campaign.id);
    expect(res.body.blockers).toEqual([
      {
        code: "NO_SENDABLE_RECIPIENTS",
        message: "Every pending recipient is on the suppression list.",
        details: { suppressedCount: 3 },
      },
    ]);
    expect(res.body).toMatchObject({ sendableRecipients: 0, chunkCount: 0, estimatedSeconds: 0 });
  });

  // --- required template variables -------------------------------------------

  it("lists MISSING_REQUIRED_VARIABLES with a count per variable, worded exactly as dispatch's 409", async () => {
    const { app } = f.harness();
    const version = await f.createVersion(["interview_at", "meet_url"]);
    const campaign = await f.createCampaign({ recipients: 5, versionId: version });
    await f.setMergeData(campaign.id, { interview_at: "Mon 1 Dec, 10:00" }, [1, 2, 3, 4]);
    await f.setMergeData(campaign.id, { meet_url: "https://meet.example/abc" }, [1, 2]);
    await f.markTested(campaign.id, version);

    const res = await preview(app, campaign.id);
    // Most-missing first, whatever order the template lists them in.
    expect(res.body.blockers).toEqual([
      {
        code: "MISSING_REQUIRED_VARIABLES",
        message: "Some recipients are missing required values: meet_url (3), interview_at (1).",
        details: {
          variables: [
            { name: "meet_url", missing: 3 },
            { name: "interview_at", missing: 1 },
          ],
        },
      },
    ]);

    const refused = await dispatch(app, campaign.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe(res.body.blockers[0].message);
    expect(refused.body.error.details).toEqual({ reason: "MISSING_REQUIRED_VARIABLES", ...res.body.blockers[0].details });
  });

  it("counts a value that is only whitespace, or null, as missing", async () => {
    const { app } = f.harness();
    const version = await f.createVersion(["meet_url"]);
    const campaign = await f.createCampaign({ recipients: 4, versionId: version });
    await f.setMergeData(campaign.id, { meet_url: "https://meet.example/abc" }, [1]);
    await f.setMergeData(campaign.id, { meet_url: "   " }, [2]);
    await f.setMergeData(campaign.id, { meet_url: "\t\n" }, [3]);
    await f.setMergeData(campaign.id, { meet_url: null }, [4]);
    await f.markTested(campaign.id, version);

    const res = await preview(app, campaign.id);
    expect(res.body.blockers).toEqual([
      {
        code: "MISSING_REQUIRED_VARIABLES",
        message: "3 recipients have no value for meet_url.",
        details: { variables: [{ name: "meet_url", missing: 3 }] },
      },
    ]);
  });

  it("never reports a variable the renderer supplies itself", async () => {
    const { app } = f.harness();
    const version = await f.createVersion(["first_name", "full_name", "email", "unsubscribe_url", "current_year", "subject"]);
    const campaign = await f.createCampaign({ recipients: 2, versionId: version });
    // The fixture puts first_name in merge_data; take it out so only the
    // system variable could satisfy it.
    await f.sql`update campaign_recipients set merge_data = merge_data - 'first_name' where campaign_id = ${campaign.id}`;
    await f.markTested(campaign.id, version);

    expect((await preview(app, campaign.id)).body.blockers).toEqual([]);
  });

  it("ignores recipients that are not PENDING", async () => {
    const { app } = f.harness();
    const version = await f.createVersion(["meet_url"]);
    const campaign = await f.createCampaign({ recipients: 3, versionId: version });
    await f.setMergeData(campaign.id, { meet_url: "https://meet.example/abc" }, [1]);
    await f.sql`update campaign_recipients set status = 'CANCELLED' where campaign_id = ${campaign.id} and position in (2, 3)`;
    await f.markTested(campaign.id, version);

    const res = await preview(app, campaign.id);
    expect(res.body).toMatchObject({ pendingRecipients: 1, blockers: [] });
  });

  it("lists missing variables after the test send and before NO_SENDABLE_RECIPIENTS, in dispatch's order", async () => {
    const { app } = f.harness();
    const version = await f.createVersion(["meet_url"]);
    const campaign = await f.createCampaign({ recipients: 2, versionId: version });
    await f.suppress(campaign.email(1), campaign.email(2));

    const res = await preview(app, campaign.id);
    expect(codes(res.body)).toEqual(["TEST_SEND_REQUIRED", "MISSING_REQUIRED_VARIABLES", "NO_SENDABLE_RECIPIENTS"]);
  });

  it("does not check variables when there is nobody to send to", async () => {
    const { app } = f.harness();
    const version = await f.createVersion(["meet_url"]);
    const campaign = await f.createCampaign({ recipients: 0, versionId: version });
    await f.markTested(campaign.id, version);

    expect(codes((await preview(app, campaign.id)).body)).toEqual(["NO_RECIPIENTS"]);
  });

  it("reports INVALID_STATUS for a campaign that is not DRAFT or SENDING", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign({ status: "PAUSED" });
    await f.markTested(campaign.id);

    const res = await preview(app, campaign.id);
    expect(res.body.blockers).toEqual([
      { code: "INVALID_STATUS", message: "A PAUSED campaign cannot be dispatched.", details: { status: "PAUSED" } },
    ]);
  });

  it("reports ALREADY_DISPATCHED once everything is queued, and retryDispatch while chunks are still PLANNED", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign({ recipients: 150 });
    await f.markTested(campaign.id);
    expect((await dispatch(app, campaign.id)).status).toBe(202);

    const queued = await preview(app, campaign.id);
    expect(queued.body).toMatchObject({ status: "SENDING", retryDispatch: false });
    expect(codes(queued.body)).toEqual(["ALREADY_DISPATCHED"]);

    // A publish that failed part-way leaves chunks PLANNED; POST /dispatch
    // then republishes them, so the preview must not block it.
    const [first] = await f.chunksOf(campaign.id);
    await f.sql`update dispatch_chunks set status = 'PLANNED', qstash_message_id = null where id = ${first!.id}`;

    const partial = await preview(app, campaign.id);
    expect(partial.body).toMatchObject({ status: "SENDING", retryDispatch: true, blockers: [] });
  });
});
