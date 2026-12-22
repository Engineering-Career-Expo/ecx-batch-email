import { randomUUID } from "node:crypto";
import type { Express, RequestHandler } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/app.js";
import { estimateSeconds } from "../../src/services/campaigns/dispatch.js";
import type { ChunkPublisher, PublishableChunk } from "../../src/services/campaigns/ports.js";
import { NOW, createControlPlaneFixtures, okPublisher } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";

const available = await databaseAvailable();
const f = createControlPlaneFixtures("dispatch");
const { ids, principals } = f;

const dispatch = (app: Express, campaignId: string, who: "admin" | "lead" = "admin") =>
  request(app).post(`/api/v1/campaigns/${campaignId}/dispatch`).set("authorization", f.bearer(who));

describe.skipIf(!available)("POST /api/v1/campaigns/:id/dispatch", () => {
  beforeAll(() => f.setup());
  afterAll(() => f.teardown());

  // --- request validation and access ---------------------------------------

  it("rejects a malformed id with 400 before any query runs", async () => {
    const { app } = f.harness();
    const res = await request(app).post("/api/v1/campaigns/not-a-uuid/dispatch").set("authorization", f.bearer("admin"));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: "VALIDATION_FAILED", details: { param: "id" } });
  });

  it("requires a bearer token", async () => {
    const { app } = f.harness();
    expect((await request(app).post(`/api/v1/campaigns/${randomUUID()}/dispatch`)).status).toBe(401);
  });

  it("answers 404 for an unknown campaign", async () => {
    const { app } = f.harness();
    expect((await dispatch(app, randomUUID())).status).toBe(404);
  });

  it("denies a track lead outside the campaign's track, on an untracked campaign, and on an unknown id", async () => {
    const { app, publisher } = f.harness();
    const other = await f.createCampaign({ trackId: ids.trackB });
    const untracked = await f.createCampaign({ trackId: null });

    expect((await dispatch(app, other.id, "lead")).status).toBe(403);
    expect((await dispatch(app, untracked.id, "lead")).status).toBe(403);
    // Same answer as a real campaign: a lead cannot probe which ids exist.
    expect((await dispatch(app, randomUUID(), "lead")).status).toBe(403);
    expect(publisher.publishCampaignChunks).not.toHaveBeenCalled();
  });

  it("lets a track lead dispatch a campaign in their own track", async () => {
    const { app, deps } = f.harness();
    const campaign = await f.createCampaign({ trackId: ids.trackA });
    await f.markTested(campaign.id);

    expect((await dispatch(app, campaign.id, "lead")).status).toBe(202);
  });

  it("mounts the dispatch limiter after authorization, keyed on the user", async () => {
    const seen: (string | undefined)[] = [];
    const limiter: RequestHandler = (req, res) => {
      seen.push(req.user?.id);
      res.status(429).json({ error: { code: "RATE_LIMITED" } });
    };
    const { app } = f.harness({}, { dispatchLimiter: limiter });
    const own = await f.createCampaign({ trackId: ids.trackA });
    const foreign = await f.createCampaign({ trackId: ids.trackB });

    expect((await dispatch(app, foreign.id, "lead")).status).toBe(403);
    expect(seen).toEqual([]);
    expect((await dispatch(app, own.id, "lead")).status).toBe(429);
    expect(seen).toEqual([principals.lead.id]);
  });

  // --- preconditions ---------------------------------------------------------

  it("refuses without a test send, and changes nothing", async () => {
    const { app, publisher, watchdog } = f.harness();
    const campaign = await f.createCampaign();

    const res = await dispatch(app, campaign.id);

    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: "TEST_SEND_REQUIRED", templateVersionId: ids.v1 });
    expect(await f.campaignStatus(campaign.id)).toBe("DRAFT");
    expect(await f.chunksOf(campaign.id)).toHaveLength(0);
    expect(publisher.publishCampaignChunks).not.toHaveBeenCalled();
    expect(watchdog.arm).not.toHaveBeenCalled();
  });

  it("refuses when the template changed after the test send", async () => {
    const { app, deps } = f.harness();
    const campaign = await f.createCampaign({ versionId: ids.v1 });
    await f.markTested(campaign.id, ids.v1);
    await f.sql`update campaigns set template_version_id = ${ids.v2} where id = ${campaign.id}`;

    const res = await dispatch(app, campaign.id);

    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: "TEST_SEND_REQUIRED", templateVersionId: ids.v2 });
  });

  it("enforces the DNS release gate where it is enforced", async () => {
    const closed = f.harness();
    closed.deps.settings = { ...closed.deps.settings, enforceReleaseGate: true, dnsReleaseGatePassed: false };
    const campaign = await f.createCampaign();
    await f.markTested(campaign.id);

    const res = await dispatch(closed.app, campaign.id);
    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe("RELEASE_GATE");
    expect(await f.campaignStatus(campaign.id)).toBe("DRAFT");

    const open = f.harness();
    open.deps.settings = { ...open.deps.settings, enforceReleaseGate: true, dnsReleaseGatePassed: true };
    await f.markTested(campaign.id);
    expect((await dispatch(open.app, campaign.id)).status).toBe(202);
  });

  it("refuses a sender address outside the allowed domains", async () => {
    const { app, deps } = f.harness();
    deps.settings = { ...deps.settings, allowedSenderDomains: ["mail.ecx.com.ng"] };
    const campaign = await f.createCampaign();
    await f.markTested(campaign.id);

    const res = await dispatch(app, campaign.id);
    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe("SENDER_DOMAIN_NOT_ALLOWED");
  });

  it("gates the campaign's own from address, not the default", async () => {
    // The default (noreply@ecx.com.ng) is allowed; this campaign's address is not.
    const allowsDefault = f.harness();
    const refused = await f.createCampaign({ sender: { fromEmail: "desk@mail.ecx.com.ng" } });
    await f.markTested(refused.id);
    const res = await dispatch(allowsDefault.app, refused.id);
    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe("SENDER_DOMAIN_NOT_ALLOWED");
    expect(await f.campaignStatus(refused.id)).toBe("DRAFT");

    // The reverse: the default is not allowed, but nothing is sent from it.
    const allowsCampaign = f.harness();
    allowsCampaign.deps.settings = { ...allowsCampaign.deps.settings, allowedSenderDomains: ["mail.ecx.com.ng"] };
    expect((await dispatch(allowsCampaign.app, refused.id)).status).toBe(202);
  });

  it("refuses a campaign with no pending recipients", async () => {
    const { app, deps } = f.harness();
    const campaign = await f.createCampaign({ recipients: 0 });
    await f.markTested(campaign.id);

    const res = await dispatch(app, campaign.id);
    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe("NO_RECIPIENTS");
  });

  it("refuses when every pending recipient is suppressed, and rolls the whole attempt back", async () => {
    const { app, deps, publisher } = f.harness();
    const campaign = await f.createCampaign({ recipients: 3 });
    await f.suppress(campaign.email(1), campaign.email(2), campaign.email(3));
    await f.markTested(campaign.id);

    const res = await dispatch(app, campaign.id);

    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: "NO_SENDABLE_RECIPIENTS", suppressedCount: 3 });
    expect(await f.campaignStatus(campaign.id)).toBe("DRAFT");
    expect(await f.chunksOf(campaign.id)).toHaveLength(0);
    expect(await f.recipientStatuses(campaign.id)).toEqual({ PENDING: 3 });
    expect(await f.auditOf(campaign.id)).toMatchObject({ dispatched_by: null, dispatched_at: null });
    expect(publisher.publishCampaignChunks).not.toHaveBeenCalled();
  });

  // --- required template variables -------------------------------------------

  it("refuses while pending recipients lack a required variable, and changes nothing", async () => {
    const { app, publisher, watchdog } = f.harness();
    const version = await f.createVersion(["meet_url"]);
    const campaign = await f.createCampaign({ recipients: 3, versionId: version });
    await f.setMergeData(campaign.id, { meet_url: "https://meet.example/abc" }, [1]);
    await f.markTested(campaign.id, version);

    const res = await dispatch(app, campaign.id);

    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe("2 recipients have no value for meet_url.");
    expect(res.body.error.details).toEqual({
      reason: "MISSING_REQUIRED_VARIABLES",
      variables: [{ name: "meet_url", missing: 2 }],
    });
    expect(await f.campaignStatus(campaign.id)).toBe("DRAFT");
    expect(await f.chunksOf(campaign.id)).toHaveLength(0);
    expect(await f.recipientStatuses(campaign.id)).toEqual({ PENDING: 3 });
    expect(await f.auditOf(campaign.id)).toMatchObject({ dispatched_by: null, dispatched_at: null });
    expect(publisher.publishCampaignChunks).not.toHaveBeenCalled();
    expect(watchdog.arm).not.toHaveBeenCalled();
  });

  it("dispatches once every pending recipient has every required value", async () => {
    const { app } = f.harness();
    const version = await f.createVersion(["interview_at", "meet_url"]);
    const campaign = await f.createCampaign({ recipients: 3, versionId: version });
    await f.setMergeData(campaign.id, { interview_at: "Mon 1 Dec, 10:00", meet_url: "https://meet.example/abc" });
    await f.markTested(campaign.id, version);

    expect((await dispatch(app, campaign.id)).status).toBe(202);
  });

  it("dispatches a template with no required variables as before", async () => {
    const { app } = f.harness();
    const version = await f.createVersion([]);
    const campaign = await f.createCampaign({ recipients: 3, versionId: version });
    await f.markTested(campaign.id, version);

    const res = await dispatch(app, campaign.id);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: "SENDING", recipientCount: 3 });
  });

  it("never blocks on a required variable the renderer supplies itself", async () => {
    const { app } = f.harness();
    const version = await f.createVersion(["first_name", "full_name", "email", "unsubscribe_url"]);
    const campaign = await f.createCampaign({ recipients: 2, versionId: version });
    // The fixture puts first_name in merge_data; take it out so only the
    // system variable could satisfy it.
    await f.sql`update campaign_recipients set merge_data = merge_data - 'first_name' where campaign_id = ${campaign.id}`;
    await f.markTested(campaign.id, version);

    expect((await dispatch(app, campaign.id)).status).toBe(202);
  });

  it("catches a template swapped for a stricter one after the upload", async () => {
    const { app, publisher } = f.harness();
    const lenient = await f.createVersion([]);
    const strict = await f.createVersion(["accept_url"]);
    const campaign = await f.createCampaign({ recipients: 3, versionId: lenient });
    // The sheet was fine for the template it was uploaded against. Then the
    // template is swapped, and even a fresh test send of the new one passes.
    await f.sql`update campaigns set template_version_id = ${strict} where id = ${campaign.id}`;
    await f.markTested(campaign.id, strict);

    const res = await dispatch(app, campaign.id);

    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({
      reason: "MISSING_REQUIRED_VARIABLES",
      variables: [{ name: "accept_url", missing: 3 }],
    });
    expect(await f.campaignStatus(campaign.id)).toBe("DRAFT");
    expect(await f.chunksOf(campaign.id)).toHaveLength(0);
    expect(publisher.publishCampaignChunks).not.toHaveBeenCalled();
  });

  it("ignores recipients that are no longer PENDING", async () => {
    const { app } = f.harness();
    const version = await f.createVersion(["meet_url"]);
    const campaign = await f.createCampaign({ recipients: 3, versionId: version });
    await f.setMergeData(campaign.id, { meet_url: "https://meet.example/abc" }, [1, 2]);
    await f.sql`update campaign_recipients set status = 'CANCELLED' where campaign_id = ${campaign.id} and position = 3`;
    await f.markTested(campaign.id, version);

    const res = await dispatch(app, campaign.id);
    expect(res.status).toBe(202);
    expect(res.body.recipientCount).toBe(2);
  });

  it("refuses a campaign that is not DRAFT", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign({ status: "PAUSED" });

    const res = await dispatch(app, campaign.id);
    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: "INVALID_STATUS", status: "PAUSED" });
  });

  it("requires test_sent_at, not only a matching tested version", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign();
    await f.sql`update campaigns set test_template_version_id = ${ids.v1} where id = ${campaign.id}`;

    const res = await dispatch(app, campaign.id);

    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: "TEST_SEND_REQUIRED", templateVersionId: ids.v1 });
    expect(await f.campaignStatus(campaign.id)).toBe("DRAFT");
  });

  // --- the happy path --------------------------------------------------------

  it("plans 100/100/50 chunks in position order, queues them all, arms the watchdog first, and returns 202", async () => {
    const { app, deps, publisher, watchdog, calls } = f.harness();
    const campaign = await f.createCampaign({ recipients: 251 });
    await f.suppress(campaign.email(2));
    await f.markTested(campaign.id);

    const res = await dispatch(app, campaign.id);

    expect(res.status).toBe(202);
    expect(res.body).toEqual({
      campaignId: campaign.id,
      status: "SENDING",
      chunkCount: 3,
      publishedChunks: 3,
      recipientCount: 250,
      suppressedCount: 1,
      estimatedSeconds: estimateSeconds(3),
      estimatedCompletionAt: new Date(NOW.getTime() + estimateSeconds(3) * 1000).toISOString(),
      watchdogArmed: true,
    });

    const chunks = await f.chunksOf(campaign.id);
    expect(chunks.map((c) => c.recipient_ids.length)).toEqual([100, 100, 50]);
    expect(chunks.map((c) => c.chunk_index)).toEqual([0, 1, 2]);
    for (const chunk of chunks) {
      expect(chunk).toMatchObject({ status: "QUEUED", epoch: 0, qstash_message_id: `msg_${chunk.id}_e0` });
    }

    // Stable file order, the suppressed recipient left out.
    const expectedOrder = await f.sql<{ id: string }[]>`
      select id from campaign_recipients
      where campaign_id = ${campaign.id} and status = 'PENDING' order by position
    `;
    expect(chunks.flatMap((c) => c.recipient_ids)).toEqual(expectedOrder.map((r) => r.id));
    expect(await f.recipientStatuses(campaign.id)).toEqual({ PENDING: 250, SUPPRESSED: 1 });

    expect(calls).toEqual([chunks.map((c) => ({ id: c.id, epoch: 0 }))]);
    expect(watchdog.arm).toHaveBeenCalledWith(campaign.id, 0);
    expect(vi.mocked(watchdog.arm).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(publisher.publishCampaignChunks).mock.invocationCallOrder[0]!
    );
    expect(await f.campaignStatus(campaign.id)).toBe("SENDING");

    const audit = await f.auditOf(campaign.id);
    expect(audit).toMatchObject({ dispatched_by: principals.admin.id, paused_by: null, cancelled_by: null });
    expect(audit!.dispatched_at).toBeInstanceOf(Date);
  });

  it("records the track lead who dispatched", async () => {
    const { app } = f.harness();
    const campaign = await f.createCampaign();
    await f.markTested(campaign.id);

    expect((await dispatch(app, campaign.id, "lead")).status).toBe(202);
    expect((await f.auditOf(campaign.id))!.dispatched_by).toBe(principals.lead.id);
  });

  it("keeps the original dispatcher when a dispatch is retried after a partial publish", async () => {
    let fail = true;
    const { publisher: ok } = okPublisher();
    const publisher: ChunkPublisher = {
      publishCampaignChunks: vi.fn(async (id: string, chunks: readonly PublishableChunk[]) => {
        if (fail) throw new Error("QStash 503");
        return ok.publishCampaignChunks(id, chunks);
      }),
    };
    const { app } = f.harness({ publisher });
    const campaign = await f.createCampaign();
    await f.markTested(campaign.id);

    expect((await dispatch(app, campaign.id, "lead")).status).toBe(503);
    const first = (await f.auditOf(campaign.id))!;
    expect(first.dispatched_by).toBe(principals.lead.id);

    fail = false;
    expect((await dispatch(app, campaign.id, "admin")).status).toBe(202);
    expect(await f.auditOf(campaign.id)).toMatchObject({ dispatched_by: principals.lead.id, dispatched_at: first.dispatched_at });
  });

  it("refuses a second dispatch once everything is queued", async () => {
    const { app, deps, publisher } = f.harness();
    const campaign = await f.createCampaign();
    await f.markTested(campaign.id);
    expect((await dispatch(app, campaign.id)).status).toBe(202);

    const again = await dispatch(app, campaign.id);
    expect(again.status).toBe(409);
    expect(again.body.error.details.reason).toBe("ALREADY_DISPATCHED");
    expect(publisher.publishCampaignChunks).toHaveBeenCalledTimes(1);
  });

  it("still dispatches when the watchdog cannot be armed", async () => {
    const { app, deps } = f.harness({ watchdog: { arm: vi.fn(async () => Promise.reject(new Error("QStash down"))) } });
    const campaign = await f.createCampaign();
    await f.markTested(campaign.id);

    const res = await dispatch(app, campaign.id);
    expect(res.status).toBe(202);
    expect(res.body.watchdogArmed).toBe(false);
    expect((await f.chunksOf(campaign.id)).every((c) => c.status === "QUEUED")).toBe(true);
  });

  // --- failure and concurrency -------------------------------------------------

  it(
    "leaves exact state after a partial publish, and a retried dispatch publishes only the remainder",
    async () => {
      let failSecondCall = true;
      const calls: PublishableChunk[][] = [];
      const publisher: ChunkPublisher = {
        publishCampaignChunks: vi.fn(async (_id: string, chunks: readonly PublishableChunk[]) => {
          calls.push([...chunks]);
          if (failSecondCall && calls.length === 2) throw new Error("QStash 503");
          return chunks.map((c) => ({ chunkId: c.id, messageId: `msg_${c.id}_e${c.epoch}` }));
        }),
      };
      const { app, deps } = f.harness({ publisher });
      const campaign = await f.createCampaign({ recipients: 10_050 }); // 101 chunks: two publish pages
      await f.markTested(campaign.id);

      const first = await dispatch(app, campaign.id);

      expect(first.status).toBe(503);
      expect(first.body.error.details).toEqual({ reason: "DISPATCH_INCOMPLETE", publishedChunks: 100, remainingChunks: 1 });
      expect(await f.campaignStatus(campaign.id)).toBe("SENDING");
      let chunks = await f.chunksOf(campaign.id);
      expect(chunks).toHaveLength(101);
      expect(chunks.slice(0, 100).every((c) => c.status === "QUEUED")).toBe(true);
      expect(chunks[100]).toMatchObject({ status: "PLANNED", qstash_message_id: null });

      failSecondCall = false;
      const retry = await dispatch(app, campaign.id);

      expect(retry.status).toBe(202);
      expect(retry.body).toMatchObject({ status: "SENDING", chunkCount: 101, publishedChunks: 1 });
      // Only the remainder, at the same epoch, hence the same dedup ID.
      expect(calls[2]).toEqual([{ id: chunks[100]!.id, epoch: 0 }]);
      chunks = await f.chunksOf(campaign.id);
      expect(chunks).toHaveLength(101);
      expect(chunks.every((c) => c.status === "QUEUED")).toBe(true);
    },
    60_000
  );

  it("treats a chunk the publisher returned no message ID for as unpublished, not as success", async () => {
    let dropOne = true;
    const publisher: ChunkPublisher = {
      publishCampaignChunks: vi.fn(async (_id: string, chunks: readonly PublishableChunk[]) => {
        const results = chunks.map((c) => ({ chunkId: c.id, messageId: `msg_${c.id}_e${c.epoch}` }));
        return dropOne ? results.slice(0, -1) : results;
      }),
    };
    const { app } = f.harness({ publisher });
    const campaign = await f.createCampaign({ recipients: 250 }); // 3 chunks in one page
    await f.markTested(campaign.id);

    const first = await dispatch(app, campaign.id);

    expect(first.status).toBe(503);
    expect(first.body.error.details).toEqual({ reason: "DISPATCH_INCOMPLETE", publishedChunks: 2, remainingChunks: 1 });
    const chunks = await f.chunksOf(campaign.id);
    expect(chunks.map((c) => c.status)).toEqual(["QUEUED", "QUEUED", "PLANNED"]);
    expect(chunks[2]!.qstash_message_id).toBeNull();

    dropOne = false;
    const retry = await dispatch(app, campaign.id);
    expect(retry.status).toBe(202);
    expect(retry.body).toMatchObject({ publishedChunks: 1, chunkCount: 3 });
    expect((await f.chunksOf(campaign.id)).every((c) => c.status === "QUEUED")).toBe(true);
  });

  it(
    "stops publishing when the campaign is paused mid-dispatch",
    async () => {
      const { publisher: inner } = okPublisher();
      let campaignId = "";
      const publisher: ChunkPublisher = {
        publishCampaignChunks: vi.fn(async (id: string, chunks: readonly PublishableChunk[]) => {
          const result = await inner.publishCampaignChunks(id, chunks);
          await f.sql`update campaigns set status = 'PAUSED' where id = ${campaignId}`;
          return result;
        }),
      };
      const { app, deps } = f.harness({ publisher });
      const campaign = await f.createCampaign({ recipients: 10_050 });
      campaignId = campaign.id;
      await f.markTested(campaign.id);

      const res = await dispatch(app, campaign.id);

      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ status: "PAUSED", chunkCount: 101, publishedChunks: 100 });
      expect(publisher.publishCampaignChunks).toHaveBeenCalledTimes(1);
      expect((await f.chunksOf(campaign.id)).filter((c) => c.status === "PLANNED")).toHaveLength(1);
    },
    60_000
  );

  it("plans exactly one chunk set under concurrent dispatches", async () => {
    const { app, deps } = f.harness();
    const campaign = await f.createCampaign({ recipients: 250 });
    await f.markTested(campaign.id);

    const responses = await Promise.all([dispatch(app, campaign.id), dispatch(app, campaign.id), dispatch(app, campaign.id)]);

    const statuses = responses.map((r) => r.status);
    expect(statuses.every((s) => s === 202 || s === 409)).toBe(true);
    expect(statuses.filter((s) => s === 202).length).toBeGreaterThanOrEqual(1);
    for (const res of responses.filter((r) => r.status === 409)) {
      expect(res.body.error.details.reason).toBe("ALREADY_DISPATCHED");
    }

    const chunks = await f.chunksOf(campaign.id);
    expect(chunks).toHaveLength(3);
    const recipientIds = chunks.flatMap((c) => c.recipient_ids);
    expect(recipientIds).toHaveLength(250);
    expect(new Set(recipientIds).size).toBe(250);
    expect(chunks.every((c) => c.status === "QUEUED")).toBe(true);
  });
});

describe("default v1 wiring", () => {
  it("mounts the campaigns router behind bearer auth", async () => {
    const res = await request(createApp()).post(`/api/v1/campaigns/${randomUUID()}/dispatch`);
    expect(res.status).toBe(401);
  });
});
