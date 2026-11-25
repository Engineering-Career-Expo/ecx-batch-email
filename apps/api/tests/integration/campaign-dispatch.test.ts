import { randomUUID } from "node:crypto";
import type { Express, RequestHandler } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/app.js";
import { createRequireAuth, type AuthPrincipal } from "../../src/api/middlewares/auth.js";
import { db } from "../../src/db/index.js";
import { signAccessToken } from "../../src/lib/tokens.js";
import { handlebarsTestRenderer } from "../../src/services/campaigns/adapters/handlebars-renderer.js";
import { memoryTestSendStore } from "../../src/services/campaigns/adapters/test-send-store.js";
import { estimateSeconds } from "../../src/services/campaigns/dispatch.js";
import type {
  ChunkPublisher,
  ControlDeps,
  PublishableChunk,
  WatchdogScheduler,
} from "../../src/services/campaigns/ports.js";
import { databaseAvailable, testSql } from "../helpers/db.js";

const available = await databaseAvailable();
const sql = testSql();

const RUN = randomUUID().slice(0, 8);
const TRACK_A = randomUUID();
const TRACK_B = randomUUID();
const TEMPLATE_ID = randomUUID();
const V1 = randomUUID();
const V2 = randomUUID();
const NOW = new Date("2026-11-25T12:00:00.000Z");

const principals = {
  admin: {
    id: randomUUID(), email: "admin@ecx.test", fullName: "Ada Admin",
    role: "ADMIN", trackIds: [], tokenVersion: 0, isActive: true,
  },
  lead: {
    id: randomUUID(), email: "lead@ecx.test", fullName: "Lee Lead",
    role: "TRACK_LEAD", trackIds: [TRACK_A], tokenVersion: 0, isActive: true,
  },
} satisfies Record<string, AuthPrincipal>;
type Who = keyof typeof principals;

const loadUser = async (id: string): Promise<AuthPrincipal | null> =>
  Object.values(principals).find((p) => p.id === id) ?? null;

const tokens = {} as Record<Who, string>;
const createdCampaigns: string[] = [];
const suppressedEmails: string[] = [];

const passThrough: RequestHandler = (_req, _res, next) => next();

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface CampaignFixture {
  recipients?: number;
  status?: string;
  trackId?: string | null;
  versionId?: string;
}

async function createCampaign(opts: CampaignFixture = {}) {
  const id = randomUUID();
  const emailPrefix = `r-${id.slice(0, 8)}-`;
  const trackId = opts.trackId === undefined ? TRACK_A : opts.trackId;
  await sql`
    insert into campaigns (id, name, template_version_id, status, track_id)
    values (${id}, ${`Dispatch test ${RUN}`}, ${opts.versionId ?? V1}, ${opts.status ?? "DRAFT"}, ${trackId})
  `;
  createdCampaigns.push(id);

  const n = opts.recipients ?? 3;
  if (n > 0) {
    await sql`
      insert into campaign_recipients (campaign_id, position, email, recipient_name, merge_data)
      select ${id}, g, ${emailPrefix} || g || '@ecx.test', 'Recipient ' || g, '{}'::jsonb
      from generate_series(1, ${n}::int) as g
    `;
  }
  return { id, email: (position: number) => `${emailPrefix}${position}@ecx.test` };
}

async function suppress(...emails: string[]) {
  for (const email of emails) {
    await sql`insert into suppression_list (email, reason) values (${email}, 'MANUAL')`;
    suppressedEmails.push(email);
  }
}

const campaignStatus = async (id: string) => (await sql`select status from campaigns where id = ${id}`)[0]?.status;

const chunksOf = (id: string) => sql<
  { id: string; chunk_index: number; status: string; epoch: number; qstash_message_id: string | null; recipient_ids: string[] }[]
>`
  select id, chunk_index, status, epoch, qstash_message_id, recipient_ids
  from dispatch_chunks where campaign_id = ${id} order by chunk_index
`;

const recipientStatuses = async (id: string) =>
  Object.fromEntries(
    (await sql<{ status: string; n: number }[]>`
      select status, count(*)::int as n from campaign_recipients where campaign_id = ${id} group by status
    `).map((r) => [r.status, r.n])
  );

// ---------------------------------------------------------------------------
// Harness: real Postgres, fake queue
// ---------------------------------------------------------------------------

function okPublisher() {
  const calls: PublishableChunk[][] = [];
  const publisher: ChunkPublisher = {
    publishCampaignChunks: vi.fn(async (_campaignId: string, chunks: readonly PublishableChunk[]) => {
      calls.push([...chunks]);
      return chunks.map((c) => ({ chunkId: c.id, messageId: `msg_${c.id}_e${c.epoch}` }));
    }),
  };
  return { publisher, calls };
}

function harness(overrides: Partial<ControlDeps> = {}, dispatchLimiter: RequestHandler = passThrough) {
  const { publisher, calls } = okPublisher();
  const watchdog: WatchdogScheduler = { arm: vi.fn(async (id: string, epoch: number) => `wd_${id}_e${epoch}`) };
  const deps: ControlDeps = {
    settings: {
      allowedSenderDomains: ["ecx.com.ng"],
      dnsReleaseGatePassed: true,
      enforceReleaseGate: false,
      senderName: "ECX 7.0 Team",
      senderEmail: "noreply@ecx.com.ng",
    },
    db,
    publisher,
    canceller: { cancelMessages: vi.fn(async () => 0) },
    watchdog,
    renderer: handlebarsTestRenderer(),
    testSender: { send: vi.fn(async () => ({ messageId: "re_test" })) },
    testSends: memoryTestSendStore({ now: () => NOW }),
    clock: { now: () => NOW },
    ...overrides,
  };
  const app = createApp({ v1: { deps, requireAuth: createRequireAuth(loadUser), dispatchLimiter } });
  return { app, deps, publisher: deps.publisher, watchdog: deps.watchdog, calls };
}

async function markTested(deps: ControlDeps, campaignId: string, templateVersionId = V1) {
  await deps.testSends.record({
    campaignId,
    templateVersionId,
    sentBy: principals.admin.id,
    sentTo: principals.admin.email,
    messageId: "re_test",
    sentAt: NOW.toISOString(),
  });
}

const dispatch = (app: Express, campaignId: string, who: Who = "admin") =>
  request(app).post(`/api/v1/campaigns/${campaignId}/dispatch`).set("authorization", `Bearer ${tokens[who]}`);

// ---------------------------------------------------------------------------

describe.skipIf(!available)("POST /api/v1/campaigns/:id/dispatch", () => {
  beforeAll(async () => {
    tokens.admin = await signAccessToken({ sub: principals.admin.id, tv: 0 });
    tokens.lead = await signAccessToken({ sub: principals.lead.id, tv: 0 });

    await sql`
      insert into tracks (id, name, slug, brand_primary_color) values
        (${TRACK_A}, ${`Dispatch A ${RUN}`}, ${`dispatch-a-${RUN}`}, '#112233'),
        (${TRACK_B}, ${`Dispatch B ${RUN}`}, ${`dispatch-b-${RUN}`}, '#445566')
    `;
    await sql`
      insert into templates (id, name, subject, mjml_content, status)
      values (${TEMPLATE_ID}, ${`Dispatch template ${RUN}`}, 'Hi', '<mjml></mjml>', 'PUBLISHED')
    `;
    await sql`
      insert into template_versions (id, template_id, version_number, subject, mjml_content, compiled_html) values
        (${V1}, ${TEMPLATE_ID}, 1, 'Hi {{name}}', '<mjml></mjml>', '<p>Hi {{name}}</p>'),
        (${V2}, ${TEMPLATE_ID}, 2, 'Hello {{name}}', '<mjml></mjml>', '<p>Hello {{name}}</p>')
    `;
  });

  afterAll(async () => {
    if (createdCampaigns.length > 0) await sql`delete from campaigns where id in ${sql(createdCampaigns)}`;
    if (suppressedEmails.length > 0) await sql`delete from suppression_list where email in ${sql(suppressedEmails)}`;
    await sql`delete from template_versions where template_id = ${TEMPLATE_ID}`;
    await sql`delete from templates where id = ${TEMPLATE_ID}`;
    await sql`delete from tracks where id in ${sql([TRACK_A, TRACK_B])}`;
    await sql.end({ timeout: 5 }).catch(() => undefined);
  });

  // --- request validation and access ---------------------------------------

  it("rejects a malformed id with 400 before any query runs", async () => {
    const { app } = harness();
    const res = await request(app)
      .post("/api/v1/campaigns/not-a-uuid/dispatch")
      .set("authorization", `Bearer ${tokens.admin}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: "VALIDATION_FAILED", details: { param: "id" } });
  });

  it("requires a bearer token", async () => {
    const { app } = harness();
    const res = await request(app).post(`/api/v1/campaigns/${randomUUID()}/dispatch`);
    expect(res.status).toBe(401);
  });

  it("answers 404 for an unknown campaign", async () => {
    const { app } = harness();
    const res = await dispatch(app, randomUUID());
    expect(res.status).toBe(404);
  });

  it("denies a track lead outside the campaign's track, on an untracked campaign, and on an unknown id", async () => {
    const { app, publisher } = harness();
    const other = await createCampaign({ trackId: TRACK_B });
    const untracked = await createCampaign({ trackId: null });

    expect((await dispatch(app, other.id, "lead")).status).toBe(403);
    expect((await dispatch(app, untracked.id, "lead")).status).toBe(403);
    // Same answer as a real campaign: a lead cannot probe which ids exist.
    expect((await dispatch(app, randomUUID(), "lead")).status).toBe(403);
    expect(publisher.publishCampaignChunks).not.toHaveBeenCalled();
  });

  it("lets a track lead dispatch a campaign in their own track", async () => {
    const { app, deps } = harness();
    const campaign = await createCampaign({ trackId: TRACK_A });
    await markTested(deps, campaign.id);

    expect((await dispatch(app, campaign.id, "lead")).status).toBe(202);
  });

  it("mounts the dispatch limiter after authorization, keyed on the user", async () => {
    const seen: (string | undefined)[] = [];
    const limiter: RequestHandler = (req, res) => {
      seen.push(req.user?.id);
      res.status(429).json({ error: { code: "RATE_LIMITED" } });
    };
    const { app } = harness({}, limiter);
    const own = await createCampaign({ trackId: TRACK_A });
    const foreign = await createCampaign({ trackId: TRACK_B });

    expect((await dispatch(app, foreign.id, "lead")).status).toBe(403);
    expect(seen).toEqual([]);
    expect((await dispatch(app, own.id, "lead")).status).toBe(429);
    expect(seen).toEqual([principals.lead.id]);
  });

  // --- preconditions ---------------------------------------------------------

  it("refuses without a test send, and changes nothing", async () => {
    const { app, publisher, watchdog } = harness();
    const campaign = await createCampaign();

    const res = await dispatch(app, campaign.id);

    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: "TEST_SEND_REQUIRED", templateVersionId: V1 });
    expect(await campaignStatus(campaign.id)).toBe("DRAFT");
    expect(await chunksOf(campaign.id)).toHaveLength(0);
    expect(publisher.publishCampaignChunks).not.toHaveBeenCalled();
    expect(watchdog.arm).not.toHaveBeenCalled();
  });

  it("refuses when the template changed after the test send", async () => {
    const { app, deps } = harness();
    const campaign = await createCampaign({ versionId: V1 });
    await markTested(deps, campaign.id, V1);
    await sql`update campaigns set template_version_id = ${V2} where id = ${campaign.id}`;

    const res = await dispatch(app, campaign.id);

    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: "TEST_SEND_REQUIRED", templateVersionId: V2 });
  });

  it("enforces the DNS release gate where it is enforced", async () => {
    const closed = harness();
    closed.deps.settings = { ...closed.deps.settings, enforceReleaseGate: true, dnsReleaseGatePassed: false };
    const campaign = await createCampaign();
    await markTested(closed.deps, campaign.id);

    const res = await dispatch(closed.app, campaign.id);
    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe("RELEASE_GATE");
    expect(await campaignStatus(campaign.id)).toBe("DRAFT");

    const open = harness();
    open.deps.settings = { ...open.deps.settings, enforceReleaseGate: true, dnsReleaseGatePassed: true };
    await markTested(open.deps, campaign.id);
    expect((await dispatch(open.app, campaign.id)).status).toBe(202);
  });

  it("refuses a sender address outside the allowed domains", async () => {
    const { app, deps } = harness();
    deps.settings = { ...deps.settings, allowedSenderDomains: ["mail.ecx.com.ng"] };
    const campaign = await createCampaign();
    await markTested(deps, campaign.id);

    const res = await dispatch(app, campaign.id);
    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe("SENDER_DOMAIN_NOT_ALLOWED");
  });

  it("refuses a campaign with no pending recipients", async () => {
    const { app, deps } = harness();
    const campaign = await createCampaign({ recipients: 0 });
    await markTested(deps, campaign.id);

    const res = await dispatch(app, campaign.id);
    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe("NO_RECIPIENTS");
  });

  it("refuses when every pending recipient is suppressed, and rolls the whole attempt back", async () => {
    const { app, deps, publisher } = harness();
    const campaign = await createCampaign({ recipients: 3 });
    await suppress(campaign.email(1), campaign.email(2), campaign.email(3));
    await markTested(deps, campaign.id);

    const res = await dispatch(app, campaign.id);

    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: "NO_SENDABLE_RECIPIENTS", suppressedCount: 3 });
    expect(await campaignStatus(campaign.id)).toBe("DRAFT");
    expect(await chunksOf(campaign.id)).toHaveLength(0);
    expect(await recipientStatuses(campaign.id)).toEqual({ PENDING: 3 });
    expect(publisher.publishCampaignChunks).not.toHaveBeenCalled();
  });

  it("refuses a campaign that is not DRAFT", async () => {
    const { app } = harness();
    const campaign = await createCampaign({ status: "PAUSED" });

    const res = await dispatch(app, campaign.id);
    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: "INVALID_STATUS", status: "PAUSED" });
  });

  it("reports an unreachable test-send store as 503, not as a missing test", async () => {
    const { app } = harness({
      testSends: { record: vi.fn(), find: vi.fn(async () => Promise.reject(new Error("ECONNREFUSED"))) },
    });
    const campaign = await createCampaign();

    const res = await dispatch(app, campaign.id);
    expect(res.status).toBe(503);
    expect(res.body.error.details.reason).toBe("TEST_SEND_STORE_UNAVAILABLE");
    expect(await campaignStatus(campaign.id)).toBe("DRAFT");
  });

  // --- the happy path --------------------------------------------------------

  it("plans 100/100/50 chunks in position order, queues them all, arms the watchdog first, and returns 202", async () => {
    const { app, deps, publisher, watchdog, calls } = harness();
    const campaign = await createCampaign({ recipients: 251 });
    await suppress(campaign.email(2));
    await markTested(deps, campaign.id);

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

    const chunks = await chunksOf(campaign.id);
    expect(chunks.map((c) => c.recipient_ids.length)).toEqual([100, 100, 50]);
    expect(chunks.map((c) => c.chunk_index)).toEqual([0, 1, 2]);
    for (const chunk of chunks) {
      expect(chunk).toMatchObject({ status: "QUEUED", epoch: 0, qstash_message_id: `msg_${chunk.id}_e0` });
    }

    // Stable file order, the suppressed recipient left out.
    const expectedOrder = await sql<{ id: string }[]>`
      select id from campaign_recipients
      where campaign_id = ${campaign.id} and status = 'PENDING' order by position
    `;
    expect(chunks.flatMap((c) => c.recipient_ids)).toEqual(expectedOrder.map((r) => r.id));
    expect(await recipientStatuses(campaign.id)).toEqual({ PENDING: 250, SUPPRESSED: 1 });

    expect(calls).toEqual([chunks.map((c) => ({ id: c.id, epoch: 0 }))]);
    expect(watchdog.arm).toHaveBeenCalledWith(campaign.id, 0);
    expect(vi.mocked(watchdog.arm).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(publisher.publishCampaignChunks).mock.invocationCallOrder[0]!
    );
    expect(await campaignStatus(campaign.id)).toBe("SENDING");
  });

  it("refuses a second dispatch once everything is queued", async () => {
    const { app, deps, publisher } = harness();
    const campaign = await createCampaign();
    await markTested(deps, campaign.id);
    expect((await dispatch(app, campaign.id)).status).toBe(202);

    const again = await dispatch(app, campaign.id);
    expect(again.status).toBe(409);
    expect(again.body.error.details.reason).toBe("ALREADY_DISPATCHED");
    expect(publisher.publishCampaignChunks).toHaveBeenCalledTimes(1);
  });

  it("still dispatches when the watchdog cannot be armed", async () => {
    const { app, deps } = harness({ watchdog: { arm: vi.fn(async () => Promise.reject(new Error("QStash down"))) } });
    const campaign = await createCampaign();
    await markTested(deps, campaign.id);

    const res = await dispatch(app, campaign.id);
    expect(res.status).toBe(202);
    expect(res.body.watchdogArmed).toBe(false);
    expect((await chunksOf(campaign.id)).every((c) => c.status === "QUEUED")).toBe(true);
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
      const { app, deps } = harness({ publisher });
      const campaign = await createCampaign({ recipients: 10_050 }); // 101 chunks: two publish pages
      await markTested(deps, campaign.id);

      const first = await dispatch(app, campaign.id);

      expect(first.status).toBe(503);
      expect(first.body.error.details).toEqual({ reason: "DISPATCH_INCOMPLETE", publishedChunks: 100, remainingChunks: 1 });
      expect(await campaignStatus(campaign.id)).toBe("SENDING");
      let chunks = await chunksOf(campaign.id);
      expect(chunks).toHaveLength(101);
      expect(chunks.slice(0, 100).every((c) => c.status === "QUEUED")).toBe(true);
      expect(chunks[100]).toMatchObject({ status: "PLANNED", qstash_message_id: null });

      failSecondCall = false;
      const retry = await dispatch(app, campaign.id);

      expect(retry.status).toBe(202);
      expect(retry.body).toMatchObject({ status: "SENDING", chunkCount: 101, publishedChunks: 1 });
      // Only the remainder, at the same epoch, hence the same dedup ID.
      expect(calls[2]).toEqual([{ id: chunks[100]!.id, epoch: 0 }]);
      chunks = await chunksOf(campaign.id);
      expect(chunks).toHaveLength(101);
      expect(chunks.every((c) => c.status === "QUEUED")).toBe(true);
    },
    60_000
  );

  it(
    "stops publishing when the campaign is paused mid-dispatch",
    async () => {
      const { publisher: inner } = okPublisher();
      let campaignId = "";
      const publisher: ChunkPublisher = {
        publishCampaignChunks: vi.fn(async (id: string, chunks: readonly PublishableChunk[]) => {
          const result = await inner.publishCampaignChunks(id, chunks);
          await sql`update campaigns set status = 'PAUSED' where id = ${campaignId}`;
          return result;
        }),
      };
      const { app, deps } = harness({ publisher });
      const campaign = await createCampaign({ recipients: 10_050 });
      campaignId = campaign.id;
      await markTested(deps, campaign.id);

      const res = await dispatch(app, campaign.id);

      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ status: "PAUSED", chunkCount: 101, publishedChunks: 100 });
      expect(publisher.publishCampaignChunks).toHaveBeenCalledTimes(1);
      const chunks = await chunksOf(campaign.id);
      expect(chunks.filter((c) => c.status === "PLANNED")).toHaveLength(1);
    },
    60_000
  );

  it("plans exactly one chunk set under concurrent dispatches", async () => {
    const { app, deps } = harness();
    const campaign = await createCampaign({ recipients: 250 });
    await markTested(deps, campaign.id);

    const responses = await Promise.all([dispatch(app, campaign.id), dispatch(app, campaign.id), dispatch(app, campaign.id)]);

    const statuses = responses.map((r) => r.status);
    expect(statuses.every((s) => s === 202 || s === 409)).toBe(true);
    expect(statuses.filter((s) => s === 202).length).toBeGreaterThanOrEqual(1);
    for (const res of responses.filter((r) => r.status === 409)) {
      expect(res.body.error.details.reason).toBe("ALREADY_DISPATCHED");
    }

    const chunks = await chunksOf(campaign.id);
    expect(chunks).toHaveLength(3);
    const ids = chunks.flatMap((c) => c.recipient_ids);
    expect(ids).toHaveLength(250);
    expect(new Set(ids).size).toBe(250);
    expect(chunks.every((c) => c.status === "QUEUED")).toBe(true);
  });
});

describe("default v1 wiring", () => {
  it("mounts the campaigns router behind bearer auth", async () => {
    const res = await request(createApp()).post(`/api/v1/campaigns/${randomUUID()}/dispatch`);
    expect(res.status).toBe(401);
  });
});
