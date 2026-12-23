import { randomUUID } from "node:crypto";
import type { Express, RequestHandler } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChunkPublisher, PublishableChunk } from "../../src/services/campaigns/ports.js";
import { RETRY_WINDOW_HOURS } from "../../src/services/campaigns/lifecycle.js";
import { createControlPlaneFixtures, type ChunkRow } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";

const available = await databaseAvailable();
const f = createControlPlaneFixtures("lifecycle");
const { ids, principals } = f;
const sql = f.sql;

type Action = "pause" | "resume" | "cancel" | "retry-failed" | "dispatch";

const call = (app: Express, campaignId: string, action: Action, who: "admin" | "lead" = "admin") =>
  request(app).post(`/api/v1/campaigns/${campaignId}/${action}`).set("authorization", f.bearer(who));

/**
 * A campaign dispatched through the real endpoint: 350 recipients, so four
 * chunks (100/100/100/50), all QUEUED at epoch 0. Tests then move individual
 * chunks into the states the send-chunk handler would leave them in.
 */
async function dispatched(h: ReturnType<typeof f.harness>, recipients = 350) {
  const campaign = await f.createCampaign({ recipients });
  await f.markTested(campaign.id);
  const res = await call(h.app, campaign.id, "dispatch");
  expect(res.status).toBe(202);
  vi.mocked(h.publisher.publishCampaignChunks).mockClear();
  vi.mocked(h.watchdog.arm).mockClear();
  h.calls.length = 0;
  return { ...campaign, chunks: [...(await f.chunksOf(campaign.id))] };
}

/** The four chunks of a 350-recipient campaign, by index. */
function four(chunks: ChunkRow[]): [ChunkRow, ChunkRow, ChunkRow, ChunkRow] {
  expect(chunks).toHaveLength(4);
  return chunks as [ChunkRow, ChunkRow, ChunkRow, ChunkRow];
}

const setCampaign = (id: string, status: string) => sql`update campaigns set status = ${status} where id = ${id}`;

async function setChunk(chunk: ChunkRow, status: string, opts: { leaseSeconds?: number; firstAttemptHoursAgo?: number | null } = {}) {
  await sql`
    update dispatch_chunks set
      status = ${status},
      lease_until = ${opts.leaseSeconds === undefined ? null : sql`now() + make_interval(secs => ${opts.leaseSeconds})`},
      first_attempt_at = ${opts.firstAttemptHoursAgo == null ? null : sql`now() - make_interval(hours => ${opts.firstAttemptHoursAgo})`},
      attempt_count = ${status === "QUEUED" || status === "PLANNED" ? 0 : 3}
    where id = ${chunk.id}
  `;
}

const setRecipients = (recipientIds: string[], status: string) =>
  sql`update campaign_recipients set status = ${status} where id in ${sql(recipientIds)}`;

const chunkById = async (campaignId: string) => new Map((await f.chunksOf(campaignId)).map((c) => [c.id, c]));

const campaignEpoch = async (id: string) =>
  (await sql<{ epoch: number }[]>`select epoch from campaigns where id = ${id}`)[0]!.epoch;

const lastError = async (id: string) =>
  (await sql<{ last_error: string | null }[]>`select last_error from campaigns where id = ${id}`)[0]!.last_error;

const recipientStatus = async (recipientIds: string[]) =>
  new Set((await sql<{ status: string }[]>`select status from campaign_recipients where id in ${sql(recipientIds)}`).map((r) => r.status));

describe.skipIf(!available)("campaign lifecycle: pause, resume, cancel, retry-failed", () => {
  beforeAll(() => f.setup());
  afterAll(() => f.teardown());

  // --- access ------------------------------------------------------------------

  describe("access", () => {
    it("validates the id, requires auth and enforces track scope on every control route", async () => {
      const h = f.harness();
      const foreign = await f.createCampaign({ trackId: ids.trackB, status: "SENDING" });

      for (const action of ["pause", "resume", "cancel", "retry-failed"] as const) {
        expect((await request(h.app).post(`/api/v1/campaigns/bad/${action}`).set("authorization", f.bearer("admin"))).status, action).toBe(400);
        expect((await request(h.app).post(`/api/v1/campaigns/${foreign.id}/${action}`)).status, action).toBe(401);
        expect((await call(h.app, foreign.id, action, "lead")).status, action).toBe(403);
        expect((await call(h.app, randomUUID(), action)).status, action).toBe(404);
      }
      expect(await f.campaignStatus(foreign.id)).toBe("SENDING");
    });

    it("throttles resume and retry-failed with the dispatch limiter, never pause or cancel", async () => {
      const limiter: RequestHandler = (_req, res) => res.status(429).json({ error: { code: "RATE_LIMITED" } });
      const h = f.harness({}, { dispatchLimiter: limiter });
      const campaign = await f.createCampaign({ status: "SENDING" });

      expect((await call(h.app, campaign.id, "pause")).status).toBe(200);
      expect((await call(h.app, campaign.id, "resume")).status).toBe(429);
      expect((await call(h.app, campaign.id, "retry-failed")).status).toBe(429);
      expect((await call(h.app, campaign.id, "cancel")).status).toBe(200);
    });
  });

  // --- pause ---------------------------------------------------------------------

  describe("pause", () => {
    it("pauses a SENDING campaign without touching the queue, and counts only live leases as in flight", async () => {
      const h = f.harness();
      const c = await dispatched(h);
      await setChunk(c.chunks[0]!, "SENDING", { leaseSeconds: 90 });
      await setChunk(c.chunks[1]!, "SENDING", { leaseSeconds: -30 }); // expired: not in flight

      const res = await call(h.app, c.id, "pause");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ campaignId: c.id, status: "PAUSED", changed: true, inFlightChunks: 1 });
      expect(await f.campaignStatus(c.id)).toBe("PAUSED");
      expect(h.publisher.publishCampaignChunks).not.toHaveBeenCalled();
      expect(h.deps.canceller.cancelMessages).not.toHaveBeenCalled();
      // Chunks are left for the handler's gate to mark HELD.
      expect((await f.chunksOf(c.id)).map((ch) => ch.status)).toEqual(["SENDING", "SENDING", "QUEUED", "QUEUED"]);
      expect((await f.auditOf(c.id))!.paused_by).toBe(principals.admin.id);
    });

    it("keeps the first pauser when a repeat pause changes nothing", async () => {
      const h = f.harness();
      const c = await dispatched(h, 50);

      expect((await call(h.app, c.id, "pause", "lead")).body.changed).toBe(true);
      expect((await call(h.app, c.id, "pause", "admin")).body.changed).toBe(false);

      expect((await f.auditOf(c.id))!.paused_by).toBe(principals.lead.id);
    });

    it("is idempotent on PAUSED and leaves PAUSED_ERROR as it is", async () => {
      const h = f.harness();
      const paused = await f.createCampaign({ status: "PAUSED" });
      const errored = await f.createCampaign({ status: "PAUSED_ERROR" });

      expect((await call(h.app, paused.id, "pause")).body).toMatchObject({ status: "PAUSED", changed: false });
      expect((await call(h.app, errored.id, "pause")).body).toMatchObject({ status: "PAUSED_ERROR", changed: false });
      expect(await f.campaignStatus(errored.id)).toBe("PAUSED_ERROR");
    });

    it("refuses campaigns that are not sending", async () => {
      const h = f.harness();
      for (const status of ["DRAFT", "COMPLETED", "COMPLETED_WITH_ERRORS", "CANCELLED"]) {
        const c = await f.createCampaign({ status });
        const res = await call(h.app, c.id, "pause");
        expect(res.status, status).toBe(409);
        expect(res.body.error.details).toEqual({ reason: "INVALID_STATUS", status });
      }
    });
  });

  // --- resume --------------------------------------------------------------------

  describe("resume", () => {
    it("republishes HELD and never-published chunks under epoch + 1 and leaves live messages alone", async () => {
      const h = f.harness();
      const c = await dispatched(h);
      const [sent, held, queued, planned] = four(c.chunks);
      await setChunk(sent, "SENT");
      await setChunk(held, "HELD", { leaseSeconds: -10 });
      await setChunk(planned, "PLANNED");
      await setCampaign(c.id, "PAUSED");

      const res = await call(h.app, c.id, "resume");

      expect(res.status).toBe(202);
      expect(res.body).toEqual({
        campaignId: c.id,
        status: "SENDING",
        changed: true,
        epoch: 1,
        republishedChunks: 2,
        publishedChunks: 2,
        watchdogArmed: true,
      });
      expect(h.calls).toEqual([[{ id: held.id, epoch: 1 }, { id: planned.id, epoch: 1 }]]);
      expect(h.watchdog.arm).toHaveBeenCalledWith(c.id, 1);

      const after = await chunkById(c.id);
      expect(after.get(held.id)).toMatchObject({ status: "QUEUED", epoch: 1, qstash_message_id: `msg_${held.id}_e1` });
      expect(after.get(planned.id)).toMatchObject({ status: "QUEUED", epoch: 1, qstash_message_id: `msg_${planned.id}_e1` });
      // Its original message is still live in QStash and now passes the gate,
      // so it keeps its epoch and with it that message's dedup ID.
      expect(after.get(queued.id)).toMatchObject({ status: "QUEUED", epoch: 0, qstash_message_id: queued.qstash_message_id });
      expect(after.get(sent.id)).toMatchObject({ status: "SENT", epoch: 0 });
      expect(await f.campaignStatus(c.id)).toBe("SENDING");
      expect(await campaignEpoch(c.id)).toBe(1);
    });

    it("opens a strictly higher epoch on every resume, even when nothing was held", async () => {
      const h = f.harness();
      const c = await dispatched(h, 50);

      for (const expected of [1, 2, 3]) {
        expect((await call(h.app, c.id, "pause")).status).toBe(200);
        const res = await call(h.app, c.id, "resume");
        expect(res.status).toBe(202);
        expect(res.body).toMatchObject({ epoch: expected, republishedChunks: 0 });
        expect(h.watchdog.arm).toHaveBeenLastCalledWith(c.id, expected);
        expect(await campaignEpoch(c.id)).toBe(expected);
      }
      // Nothing was republished, so no chunk was moved to a new epoch.
      expect((await f.chunksOf(c.id)).map((chunk) => chunk.epoch)).toEqual([0]);
    });

    it("continues from campaigns.epoch, not from the chunks' epochs", async () => {
      const h = f.harness();
      const c = await dispatched(h, 50);
      await setChunk(c.chunks[0]!, "HELD");
      await sql`update campaigns set status = 'PAUSED', epoch = 7 where id = ${c.id}`;

      const res = await call(h.app, c.id, "resume");

      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ epoch: 8, republishedChunks: 1 });
      expect(h.calls).toEqual([[{ id: c.chunks[0]!.id, epoch: 8 }]]);
      expect(h.watchdog.arm).toHaveBeenCalledWith(c.id, 8);
      expect(await campaignEpoch(c.id)).toBe(8);
    });

    it("resumes a PAUSED_ERROR campaign", async () => {
      const h = f.harness();
      const c = await dispatched(h, 50);
      await setChunk(c.chunks[0]!, "HELD");
      await setCampaign(c.id, "PAUSED_ERROR");

      const res = await call(h.app, c.id, "resume");
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ status: "SENDING", republishedChunks: 1, publishedChunks: 1 });
    });

    it("clears last_error, so a later manual pause does not show the old reason", async () => {
      const h = f.harness();
      const c = await dispatched(h, 50);
      await setChunk(c.chunks[0]!, "HELD");
      await sql`update campaigns set status = 'PAUSED_ERROR', last_error = 'Resend 403: domain not verified' where id = ${c.id}`;

      expect((await call(h.app, c.id, "resume")).status).toBe(202);
      expect(await lastError(c.id)).toBeNull();

      expect((await call(h.app, c.id, "pause")).body).toMatchObject({ status: "PAUSED" });
      expect(await lastError(c.id)).toBeNull();
    });

    it("keeps last_error when a PAUSED_ERROR campaign is cancelled", async () => {
      const h = f.harness();
      const c = await f.createCampaign({ status: "PAUSED_ERROR" });
      await sql`update campaigns set last_error = 'Resend 403: domain not verified' where id = ${c.id}`;

      expect((await call(h.app, c.id, "cancel")).body).toMatchObject({ status: "CANCELLED" });
      expect(await lastError(c.id)).toBe("Resend 403: domain not verified");
    });

    it("is a no-op on a SENDING campaign with nothing left to publish", async () => {
      const h = f.harness();
      const c = await dispatched(h, 50);

      const res = await call(h.app, c.id, "resume");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        campaignId: c.id, status: "SENDING", changed: false, epoch: 0,
        republishedChunks: 0, publishedChunks: 0, watchdogArmed: null,
      });
      expect(h.publisher.publishCampaignChunks).not.toHaveBeenCalled();
      expect(h.watchdog.arm).not.toHaveBeenCalled();
    });

    it(
      "leaves a recoverable state when its publish fails, and a repeated resume publishes the rest at the same epoch",
      async () => {
        let fail = true;
        const calls: PublishableChunk[][] = [];
        const publisher: ChunkPublisher = {
          publishCampaignChunks: vi.fn(async (_id: string, chunks: readonly PublishableChunk[]) => {
            calls.push([...chunks]);
            if (fail) throw new Error("QStash 503");
            return chunks.map((ch) => ({ chunkId: ch.id, messageId: `msg_${ch.id}_e${ch.epoch}` }));
          }),
        };
        const h = f.harness();
        const c = await dispatched(h, 50);
        await setChunk(c.chunks[0]!, "HELD");
        await setCampaign(c.id, "PAUSED");
        const failing = f.harness({ publisher });

        const first = await call(failing.app, c.id, "resume");
        expect(first.status).toBe(503);
        expect(first.body.error.details).toEqual({ reason: "DISPATCH_INCOMPLETE", publishedChunks: 0, remainingChunks: 1 });
        expect(await f.campaignStatus(c.id)).toBe("SENDING");
        expect((await f.chunksOf(c.id))[0]).toMatchObject({ status: "PLANNED", epoch: 1 });

        fail = false;
        const again = await call(failing.app, c.id, "resume");
        expect(again.status).toBe(202);
        expect(again.body).toMatchObject({ changed: false, epoch: 1, publishedChunks: 1 });
        expect(calls.at(-1)).toEqual([{ id: c.chunks[0]!.id, epoch: 1 }]);
        expect((await f.chunksOf(c.id))[0]).toMatchObject({ status: "QUEUED", epoch: 1 });
      }
    );

    it("refuses campaigns that were never dispatched or are finished", async () => {
      const h = f.harness();
      for (const status of ["DRAFT", "CANCELLED", "COMPLETED", "COMPLETED_WITH_ERRORS"]) {
        const c = await f.createCampaign({ status });
        const res = await call(h.app, c.id, "resume");
        expect(res.status, status).toBe(409);
        expect(res.body.error.details).toEqual({ reason: "INVALID_STATUS", status });
      }
    });
  });

  // --- cancel --------------------------------------------------------------------

  describe("cancel", () => {
    it("cancels pending work, deletes queued messages, and leaves sent and in-flight chunks alone", async () => {
      const h = f.harness();
      const c = await dispatched(h);
      const [sent, inFlight, queued, held] = four(c.chunks);
      await setChunk(sent, "SENT");
      await setRecipients(sent.recipient_ids, "SENT");
      await setChunk(inFlight, "SENDING", { leaseSeconds: 90 });
      await setChunk(held, "HELD");

      const res = await call(h.app, c.id, "cancel");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        campaignId: c.id,
        status: "CANCELLED",
        changed: true,
        cancelledChunks: 2,
        cancelledRecipients: 250, // every PENDING recipient (DISPATCH_FLOW s6.3 step 3)
        inFlightChunks: 1,
        queueMessagesCancelled: 2,
      });
      expect(h.deps.canceller.cancelMessages).toHaveBeenCalledWith(
        expect.arrayContaining([queued.qstash_message_id, held.qstash_message_id])
      );

      const after = await chunkById(c.id);
      expect(after.get(sent.id)!.status).toBe("SENT");
      expect(after.get(inFlight.id)!.status).toBe("SENDING");
      expect(after.get(queued.id)!.status).toBe("CANCELLED");
      expect(after.get(held.id)!.status).toBe("CANCELLED");
      expect(await recipientStatus(sent.recipient_ids)).toEqual(new Set(["SENT"]));
      expect(await f.recipientStatuses(c.id)).toEqual({ SENT: 100, CANCELLED: 250 });
      expect(await f.campaignStatus(c.id)).toBe("CANCELLED");
      expect((await f.auditOf(c.id))!.cancelled_by).toBe(principals.admin.id);
    });

    it("cancels SENDING chunks whose lease has expired, but not those still inside it", async () => {
      const h = f.harness();
      const c = await dispatched(h);
      const [expired, live, queued, sent] = four(c.chunks);
      await setChunk(expired, "SENDING", { leaseSeconds: -30 });
      await setChunk(live, "SENDING", { leaseSeconds: 90 });
      await setChunk(sent, "SENT");

      const res = await call(h.app, c.id, "cancel");

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ changed: true, cancelledChunks: 2, inFlightChunks: 1 });
      expect(h.deps.canceller.cancelMessages).toHaveBeenCalledWith(
        expect.arrayContaining([expired.qstash_message_id, queued.qstash_message_id])
      );
      expect(vi.mocked(h.deps.canceller.cancelMessages).mock.calls[0]![0]).not.toContain(live.qstash_message_id);

      const after = await chunkById(c.id);
      expect(after.get(expired.id)!.status).toBe("CANCELLED");
      expect(after.get(live.id)!.status).toBe("SENDING");
      expect(after.get(queued.id)!.status).toBe("CANCELLED");
      expect(after.get(sent.id)!.status).toBe("SENT");
      const [lease] = await sql`select lease_until from dispatch_chunks where id = ${expired.id}`;
      expect(lease!.lease_until).toBeNull();
    });

    it("still cancels when deleting the queued messages fails", async () => {
      const h = f.harness({ canceller: { cancelMessages: vi.fn(async () => Promise.reject(new Error("QStash down"))) } });
      const c = await dispatched(h, 50);

      const res = await call(h.app, c.id, "cancel");

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ changed: true, cancelledChunks: 1, queueMessagesCancelled: 0 });
      expect(await f.campaignStatus(c.id)).toBe("CANCELLED");
    });

    it("is idempotent, and keeps the first canceller", async () => {
      const h = f.harness();
      const c = await dispatched(h, 50);
      expect((await call(h.app, c.id, "cancel", "lead")).body.changed).toBe(true);

      const again = await call(h.app, c.id, "cancel", "admin");
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ changed: false, cancelledChunks: 0, cancelledRecipients: 0 });
      expect(h.deps.canceller.cancelMessages).toHaveBeenCalledTimes(1);
      expect((await f.auditOf(c.id))!.cancelled_by).toBe(principals.lead.id);
    });

    it("cancels a DRAFT campaign, and nothing can be dispatched or resumed afterwards", async () => {
      const h = f.harness();
      const c = await f.createCampaign({ recipients: 5 });
      await f.markTested(c.id);

      const res = await call(h.app, c.id, "cancel");
      expect(res.body).toMatchObject({ changed: true, cancelledChunks: 0, cancelledRecipients: 5 });
      expect(h.deps.canceller.cancelMessages).not.toHaveBeenCalled();

      expect((await call(h.app, c.id, "dispatch")).body.error.details.reason).toBe("INVALID_STATUS");
      expect((await call(h.app, c.id, "resume")).body.error.details.reason).toBe("INVALID_STATUS");
    });

    it("refuses a completed campaign", async () => {
      const h = f.harness();
      for (const status of ["COMPLETED", "COMPLETED_WITH_ERRORS"]) {
        const c = await f.createCampaign({ status });
        expect((await call(h.app, c.id, "cancel")).status, status).toBe(409);
        expect(await f.campaignStatus(c.id)).toBe(status);
      }
    });

    it("wins against a concurrent pause", async () => {
      const h = f.harness();
      const c = await dispatched(h, 50);

      const [pause, cancel] = await Promise.all([call(h.app, c.id, "pause"), call(h.app, c.id, "cancel")]);

      expect(cancel.status).toBe(200);
      expect([200, 409]).toContain(pause.status);
      expect(await f.campaignStatus(c.id)).toBe("CANCELLED");
    });
  });

  // --- retry-failed ------------------------------------------------------------------

  describe("retry-failed", () => {
    /** Chunk 1 failed an hour ago (one recipient suppressed at freeze), chunk 2 failed 25h ago, chunk 3 needs review. */
    async function withFailures(h: ReturnType<typeof f.harness>) {
      const c = await dispatched(h);
      const [sent, recent, expired, review] = four(c.chunks);

      await setChunk(sent, "SENT");
      await setRecipients(sent.recipient_ids, "SENT");

      const suppressedAtFreeze = recent.recipient_ids[0]!;
      const recentFailed = recent.recipient_ids.slice(1);
      await setChunk(recent, "FAILED", { firstAttemptHoursAgo: 1 });
      await sql`update dispatch_chunks set send_set = ${recentFailed}::uuid[] where id = ${recent.id}`;
      await setRecipients([suppressedAtFreeze], "SUPPRESSED");
      await setRecipients(recentFailed, "FAILED");

      await setChunk(expired, "FAILED", { firstAttemptHoursAgo: RETRY_WINDOW_HOURS + 2 });
      await setRecipients(expired.recipient_ids, "FAILED");

      await setChunk(review, "NEEDS_REVIEW", { firstAttemptHoursAgo: 30 });

      await sql`update campaigns set failed_count = ${recentFailed.length + expired.recipient_ids.length} where id = ${c.id}`;
      return { ...c, sent, recent, expired, review, recentFailed, suppressedAtFreeze };
    }

    it("retries only failed chunks inside the idempotency window, keeping their frozen payload", async () => {
      const h = f.harness();
      const c = await withFailures(h);
      const before = await sql`select first_attempt_at, send_set from dispatch_chunks where id = ${c.recent.id}`;

      const res = await call(h.app, c.id, "retry-failed");

      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({
        campaignId: c.id,
        status: "SENDING",
        epoch: 1,
        retriedChunks: 1,
        recipientsReset: 99,
        publishedChunks: 1,
        watchdogArmed: true,
      });
      expect(res.body.skipped).toEqual([
        { chunkId: c.expired.id, chunkIndex: 2, reason: "IDEMPOTENCY_WINDOW_EXPIRED", firstAttemptAt: expect.any(String) },
      ]);
      expect(h.calls).toEqual([[{ id: c.recent.id, epoch: 1 }]]);
      expect(h.watchdog.arm).toHaveBeenCalledWith(c.id, 1);

      const [recent] = await sql`
        select status, epoch, attempt_count, lease_until, first_attempt_at, send_set
        from dispatch_chunks where id = ${c.recent.id}
      `;
      expect(recent).toMatchObject({ status: "QUEUED", epoch: 1, attempt_count: 0, lease_until: null });
      expect(recent!.first_attempt_at).toEqual(before[0]!.first_attempt_at);
      expect(recent!.send_set).toEqual(before[0]!.send_set);

      expect(await recipientStatus(c.recentFailed)).toEqual(new Set(["PENDING"]));
      expect(await recipientStatus([c.suppressedAtFreeze])).toEqual(new Set(["SUPPRESSED"]));
      expect(await recipientStatus(c.expired.recipient_ids)).toEqual(new Set(["FAILED"]));

      const after = await chunkById(c.id);
      expect(after.get(c.expired.id)).toMatchObject({ status: "FAILED", epoch: 0 });
      expect(after.get(c.review.id)).toMatchObject({ status: "NEEDS_REVIEW", epoch: 0 });
      expect(after.get(c.sent.id)).toMatchObject({ status: "SENT", epoch: 0 });
      expect((await sql`select failed_count, epoch from campaigns where id = ${c.id}`)[0]).toMatchObject({
        failed_count: 100,
        epoch: 1,
      });
    });

    it("shares one epoch sequence with resume", async () => {
      const h = f.harness();
      const c = await withFailures(h);
      expect((await call(h.app, c.id, "retry-failed")).body).toMatchObject({ epoch: 1 });

      expect((await call(h.app, c.id, "pause")).status).toBe(200);
      const res = await call(h.app, c.id, "resume");

      expect(res.body).toMatchObject({ epoch: 2 });
      expect(await campaignEpoch(c.id)).toBe(2);
      // The retried chunk is QUEUED with a live message, so resume leaves it at epoch 1.
      expect((await chunkById(c.id)).get(c.recent.id)).toMatchObject({ status: "QUEUED", epoch: 1 });
    });

    it("reopens a COMPLETED_WITH_ERRORS campaign", async () => {
      const h = f.harness();
      const c = await withFailures(h);
      await setCampaign(c.id, "COMPLETED_WITH_ERRORS");

      const res = await call(h.app, c.id, "retry-failed");
      expect(res.status).toBe(202);
      expect(res.body.status).toBe("SENDING");
      expect(await f.campaignStatus(c.id)).toBe("SENDING");
    });

    it("treats a failed chunk that never reached the provider as retryable", async () => {
      const h = f.harness();
      const c = await dispatched(h, 50);
      await setChunk(c.chunks[0]!, "FAILED", { firstAttemptHoursAgo: null });

      const res = await call(h.app, c.id, "retry-failed");
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ retriedChunks: 1, skipped: [] });
    });

    it("refuses when nothing can be retried safely, and changes nothing", async () => {
      const h = f.harness();
      const c = await dispatched(h, 50);
      await setChunk(c.chunks[0]!, "FAILED", { firstAttemptHoursAgo: 30 });

      const res = await call(h.app, c.id, "retry-failed");

      expect(res.status).toBe(409);
      expect(res.body.error.details).toMatchObject({ reason: "NO_RETRYABLE_CHUNKS" });
      expect(res.body.error.details.skipped).toHaveLength(1);
      expect((await f.chunksOf(c.id))[0]).toMatchObject({ status: "FAILED", epoch: 0 });
      expect(h.publisher.publishCampaignChunks).not.toHaveBeenCalled();
    });

    it("asks for a resume first on a paused campaign, and refuses other states", async () => {
      const h = f.harness();
      for (const status of ["PAUSED", "PAUSED_ERROR"]) {
        const c = await f.createCampaign({ status });
        const res = await call(h.app, c.id, "retry-failed");
        expect(res.status, status).toBe(409);
        expect(res.body.error.details).toEqual({ reason: "RESUME_FIRST", status });
      }
      for (const status of ["DRAFT", "COMPLETED", "CANCELLED"]) {
        const c = await f.createCampaign({ status });
        const res = await call(h.app, c.id, "retry-failed");
        expect(res.status, status).toBe(409);
        expect(res.body.error.details).toEqual({ reason: "INVALID_STATUS", status });
      }
    });
  });
});
