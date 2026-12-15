import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/app.js";
import { NON_RETRYABLE_HEADER, ROUTES } from "../../src/config/constants.js";
import { env } from "../../src/config/env.js";
import { db } from "../../src/db/index.js";
import type { RepublishableChunk, WatchdogQueue } from "../../src/services/queue/watchdog.js";
import { createControlPlaneFixtures, okPublisher } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";
import { signLikeQStash } from "../helpers/qstash-signature.js";

/**
 * POST /internal/jobs/watchdog end to end: signed request in, database state
 * out, with fake QStash ports. Contract: DISPATCH_FLOW s4, s7.
 */

const available = await databaseAvailable();

const PATH = ROUTES.INTERNAL_JOBS.WATCHDOG;
const URL = `${env.APP_BASE_URL}${PATH}`;

function fakeQueue(opts: { rearmFails?: boolean; republishFails?: boolean } = {}) {
  const republished: RepublishableChunk[][] = [];
  const rearms: { campaignId: string; epoch: number; run: number }[] = [];
  const queue: WatchdogQueue = {
    republishChunks: vi.fn(async (_campaignId: string, chunks: readonly RepublishableChunk[]) => {
      if (opts.republishFails) throw new Error("qstash down");
      republished.push([...chunks]);
      return chunks.map((c) => ({ chunkId: c.id, messageId: `msg_${c.id}_e${c.epoch}_a${c.attempt}` }));
    }),
    rearm: vi.fn(async (campaignId: string, epoch: number, run: number) => {
      if (opts.rearmFails) throw new Error("qstash down");
      rearms.push({ campaignId, epoch, run });
      return `wd_${campaignId}_e${epoch}_r${run}`;
    }),
  };
  return { queue, republished, rearms };
}

describe.skipIf(!available)("watchdog handler against real Postgres", () => {
  const f = createControlPlaneFixtures("watchdog");

  beforeAll(() => f.setup());
  afterAll(() => f.teardown());

  function harness(opts: Parameters<typeof fakeQueue>[0] = {}) {
    const q = fakeQueue(opts);
    const p = okPublisher();
    const app = createApp({ internal: { watchdog: { db, publisher: p.publisher, queue: q.queue } } });
    const deliver = (body: Record<string, unknown> | string) => {
      const raw = typeof body === "string" ? body : JSON.stringify(body);
      return request(app)
        .post(PATH)
        .set("Content-Type", "application/json")
        .set("Upstash-Signature", signLikeQStash({ signingKey: env.QSTASH_CURRENT_SIGNING_KEY, url: URL, body: raw }))
        .send(raw);
    };
    return { ...q, publishCalls: p.calls, deliver };
  }

  interface ChunkSpec {
    status: string;
    /** 1-based recipient positions in this chunk. */
    positions: number[];
    epoch?: number;
    attempts?: number;
    /** Seconds from now; negative = in the past. */
    leaseIn?: number;
    firstAttemptHoursAgo?: number;
    updatedSecondsAgo?: number;
  }

  /** A campaign with its chunks written directly, in whatever state the test needs. */
  async function campaignWith(chunks: ChunkSpec[], opts: { status?: string; epoch?: number; recipients?: number } = {}) {
    const recipients = opts.recipients ?? Math.max(1, ...chunks.flatMap((c) => c.positions));
    const campaign = await f.createCampaign({ recipients, status: opts.status ?? "SENDING" });
    if (opts.epoch !== undefined) await f.sql`update campaigns set epoch = ${opts.epoch} where id = ${campaign.id}`;

    const chunkIds: string[] = [];
    for (const [index, c] of chunks.entries()) {
      const id = randomUUID();
      chunkIds.push(id);
      await f.sql`
        insert into dispatch_chunks (id, campaign_id, chunk_index, recipient_ids, status, idempotency_key,
                                     recipient_count, epoch, attempt_count, lease_until, first_attempt_at, updated_at)
        select ${id}, ${campaign.id}, ${index}, array_agg(id order by position), ${c.status},
               ${`ecx/${campaign.id}/chunk-${id}`}, count(*), ${c.epoch ?? opts.epoch ?? 0}, ${c.attempts ?? 0},
               case when ${c.leaseIn ?? null}::int is null then null
                    else now() + make_interval(secs => ${c.leaseIn ?? 0}) end,
               case when ${c.firstAttemptHoursAgo ?? null}::numeric is null then null
                    else now() - ${c.firstAttemptHoursAgo ?? 0}::numeric * interval '1 hour' end,
               now() - make_interval(secs => ${c.updatedSecondsAgo ?? 0})
        from campaign_recipients
        where campaign_id = ${campaign.id} and position = any(${c.positions}::int[])
      `;
    }
    return { ...campaign, chunkIds, body: { campaignId: campaign.id, epoch: opts.epoch ?? 0 } };
  }

  const setRecipients = (campaignId: string, positions: number[], status: string) =>
    f.sql`update campaign_recipients set status = ${status}
          where campaign_id = ${campaignId} and position = any(${positions}::int[])`;

  const chunkRow = async (id: string) =>
    (
      await f.sql<{ status: string; epoch: number; qstash_message_id: string | null; lease_until: Date | null; last_error: string | null }[]>`
        select status, epoch, qstash_message_id, lease_until, last_error from dispatch_chunks where id = ${id}
      `
    )[0]!;

  const campaignRow = async (id: string) =>
    (
      await f.sql<{ status: string; sent_count: number; failed_count: number }[]>`
        select status, sent_count, failed_count from campaigns where id = ${id}
      `
    )[0]!;

  // ---------------------------------------------------------------------------
  // Stops
  // ---------------------------------------------------------------------------

  it("rejects a malformed body as non-retryable", async () => {
    const h = harness();
    const res = await h.deliver({ campaignId: "nope", epoch: -1 });
    expect(res.status).toBe(489);
    expect(res.headers[NON_RETRYABLE_HEADER.toLowerCase()]).toBe("true");
  });

  it("stops without re-arming when the campaign does not exist", async () => {
    const h = harness();
    const res = await h.deliver({ campaignId: randomUUID(), epoch: 0 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: "committed", stopped: "CAMPAIGN_NOT_FOUND" });
    expect(h.rearms).toHaveLength(0);
  });

  it("retires a chain armed for an older epoch", async () => {
    const h = harness();
    const c = await campaignWith([{ status: "PLANNED", positions: [1] }], { epoch: 2 });

    const res = await h.deliver({ campaignId: c.id, epoch: 1, run: 4 });

    expect(res.body).toMatchObject({ stopped: "SUPERSEDED", campaignEpoch: 2 });
    expect(h.publishCalls).toHaveLength(0);
    expect(h.rearms).toHaveLength(0);
    expect((await chunkRow(c.chunkIds[0]!)).status).toBe("PLANNED");
  });

  it.each(["PAUSED", "CANCELLED", "COMPLETED"])("stops on a %s campaign and touches nothing", async (status) => {
    const h = harness();
    const c = await campaignWith([{ status: "PLANNED", positions: [1] }], { status });

    const res = await h.deliver(c.body);

    expect(res.body).toMatchObject({ stopped: "NOT_SENDING", status });
    expect(h.publishCalls).toHaveLength(0);
    expect(h.rearms).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // Recovery
  // ---------------------------------------------------------------------------

  it("publishes PLANNED chunks and arms the next run", async () => {
    const h = harness();
    const c = await campaignWith([
      { status: "PLANNED", positions: [1] },
      { status: "QUEUED", positions: [2] },
    ]);

    const res = await h.deliver({ ...c.body, run: 3 });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: "committed", published: 1, nextRun: 4, openChunks: 2 });
    expect(h.publishCalls.flat().map((x) => x.id)).toEqual([c.chunkIds[0]]);
    expect(await chunkRow(c.chunkIds[0]!)).toMatchObject({ status: "QUEUED", qstash_message_id: `msg_${c.chunkIds[0]}_e0` });
    expect(h.rearms).toEqual([{ campaignId: c.id, epoch: 0, run: 4 }]);
  });

  it("treats a missing run as run 0, the message dispatch arms", async () => {
    const h = harness();
    const c = await campaignWith([{ status: "QUEUED", positions: [1] }]);
    await h.deliver({ campaignId: c.id, epoch: 0 });
    expect(h.rearms).toEqual([{ campaignId: c.id, epoch: 0, run: 1 }]);
  });

  it("resets an expired SENDING lease to RETRY and republishes it under its attempt number", async () => {
    const h = harness();
    const c = await campaignWith([{ status: "SENDING", positions: [1, 2], attempts: 2, leaseIn: -30, firstAttemptHoursAgo: 1 }]);

    const res = await h.deliver(c.body);

    expect(res.body).toMatchObject({ leasesRecovered: 1, republished: 1 });
    expect(h.republished).toEqual([[{ id: c.chunkIds[0], epoch: 0, attempt: 2 }]]);
    expect(await chunkRow(c.chunkIds[0]!)).toMatchObject({
      status: "RETRY",
      lease_until: null,
      qstash_message_id: `msg_${c.chunkIds[0]}_e0_a2`,
      last_error: expect.stringContaining("Lease expired"),
    });
    expect(h.rearms).toHaveLength(1);
  });

  it("leaves a chunk inside a live lease alone", async () => {
    const h = harness();
    const c = await campaignWith([{ status: "SENDING", positions: [1], attempts: 1, leaseIn: 90, firstAttemptHoursAgo: 1 }]);

    const res = await h.deliver(c.body);

    expect(res.body).toMatchObject({ leasesRecovered: 0, republished: 0, openChunks: 1 });
    expect((await chunkRow(c.chunkIds[0]!)).status).toBe("SENDING");
    expect(h.rearms).toHaveLength(1);
  });

  it("republishes QUEUED / RETRY chunks untouched past the stale threshold, and only those", async () => {
    const h = harness();
    const c = await campaignWith([
      { status: "QUEUED", positions: [1], updatedSecondsAgo: 1200 },
      { status: "RETRY", positions: [2], attempts: 1, firstAttemptHoursAgo: 1, updatedSecondsAgo: 1200 },
      { status: "QUEUED", positions: [3], updatedSecondsAgo: 60 },
    ]);

    const res = await h.deliver(c.body);

    expect(res.body).toMatchObject({ republished: 2 });
    expect(h.republished.flat().map((x) => x.id).sort()).toEqual([c.chunkIds[0], c.chunkIds[1]].sort());
    expect((await chunkRow(c.chunkIds[2]!)).qstash_message_id).toBeNull();

    // The new message restarted the stale clock: the next run leaves them alone.
    const again = harness();
    await again.deliver(c.body);
    expect(again.republished).toHaveLength(0);
  });

  it("re-plans a HELD chunk stranded in a SENDING campaign at the current epoch", async () => {
    const h = harness();
    const c = await campaignWith([{ status: "HELD", positions: [1], epoch: 1 }], { epoch: 2 });

    const res = await h.deliver(c.body);

    expect(res.body).toMatchObject({ replanned: 1, published: 1 });
    expect(h.publishCalls.flat()).toEqual([{ id: c.chunkIds[0], epoch: 2 }]);
    expect(await chunkRow(c.chunkIds[0]!)).toMatchObject({ status: "QUEUED", epoch: 2 });
  });

  it("escalates chunks unresolved past the ambiguity window instead of republishing them", async () => {
    const h = harness();
    const c = await campaignWith([
      { status: "RETRY", positions: [1], attempts: 3, firstAttemptHoursAgo: 23.5, updatedSecondsAgo: 1200 },
      { status: "SENDING", positions: [2], attempts: 1, leaseIn: -10, firstAttemptHoursAgo: 30 },
      { status: "SENDING", positions: [3], attempts: 1, leaseIn: 60, firstAttemptHoursAgo: 30 },
    ]);

    const res = await h.deliver(c.body);

    expect(res.body).toMatchObject({ escalated: 2, republished: 0, leasesRecovered: 0 });
    expect(await chunkRow(c.chunkIds[0]!)).toMatchObject({ status: "NEEDS_REVIEW", last_error: expect.stringContaining("Resend") });
    expect((await chunkRow(c.chunkIds[1]!)).status).toBe("NEEDS_REVIEW");
    // Live lease: its handler is mid-send and will commit.
    expect((await chunkRow(c.chunkIds[2]!)).status).toBe("SENDING");
    expect(h.republished).toHaveLength(0);
  });

  it("keeps going when a publish fails, and still arms the next run", async () => {
    const h = harness({ republishFails: true });
    const c = await campaignWith([{ status: "QUEUED", positions: [1], updatedSecondsAgo: 1200 }]);

    const res = await h.deliver(c.body);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ republished: 0, nextRun: 1 });
    expect((await chunkRow(c.chunkIds[0]!)).status).toBe("QUEUED");
  });

  it("answers 503 when it cannot arm the next run, and a QStash retry of the run is harmless", async () => {
    const c = await campaignWith([{ status: "PLANNED", positions: [1] }]);

    const failing = harness({ rearmFails: true });
    const res = await failing.deliver(c.body);
    expect(res.status).toBe(503);
    expect((await chunkRow(c.chunkIds[0]!)).status).toBe("QUEUED");

    const retry = harness();
    const again = await retry.deliver(c.body);
    expect(again.status).toBe(200);
    expect(retry.publishCalls).toHaveLength(0);
    expect(retry.rearms).toEqual([{ campaignId: c.id, epoch: 0, run: 1 }]);
  });

  // ---------------------------------------------------------------------------
  // Counters and completion
  // ---------------------------------------------------------------------------

  it("completes the campaign once every chunk is terminal, reconciling counters, and stops the chain", async () => {
    const h = harness();
    const c = await campaignWith([
      { status: "SENT", positions: [1, 2] },
      { status: "CANCELLED", positions: [3] },
    ]);
    // A webhook moved recipient 2 on before the commit; the counter missed it.
    await setRecipients(c.id, [1], "SENT");
    await setRecipients(c.id, [2], "DELIVERED");
    await f.sql`update campaigns set sent_count = 1 where id = ${c.id}`;

    const res = await h.deliver(c.body);

    expect(res.body).toMatchObject({ result: "committed", completed: "COMPLETED" });
    expect(await campaignRow(c.id)).toEqual({ status: "COMPLETED", sent_count: 2, failed_count: 0 });
    expect(h.rearms).toHaveLength(0);
  });

  it.each([
    ["a FAILED chunk", "FAILED", null],
    ["a NEEDS_REVIEW chunk", "NEEDS_REVIEW", null],
    ["a FAILED recipient", "SENT", "FAILED"],
  ])("finishes COMPLETED_WITH_ERRORS with %s", async (_label, chunkStatus, recipientStatus) => {
    const h = harness();
    const c = await campaignWith([
      { status: "SENT", positions: [1] },
      { status: chunkStatus, positions: [2] },
    ]);
    await setRecipients(c.id, [1], "SENT");
    if (recipientStatus) await setRecipients(c.id, [2], recipientStatus);

    const res = await h.deliver(c.body);

    expect(res.body).toMatchObject({ completed: "COMPLETED_WITH_ERRORS" });
    expect(await campaignRow(c.id)).toMatchObject({
      status: "COMPLETED_WITH_ERRORS",
      sent_count: 1,
      failed_count: recipientStatus === "FAILED" ? 1 : 0,
    });
  });

  it("reconciles counters while chunks are still open, without finishing", async () => {
    const h = harness();
    const c = await campaignWith([
      { status: "SENT", positions: [1] },
      { status: "QUEUED", positions: [2] },
    ]);
    await setRecipients(c.id, [1], "BOUNCED");

    await h.deliver(c.body);

    expect(await campaignRow(c.id)).toEqual({ status: "SENDING", sent_count: 1, failed_count: 0 });
    expect(h.rearms).toHaveLength(1);
  });

  it("escalation can be what finishes a campaign", async () => {
    const h = harness();
    const c = await campaignWith([
      { status: "SENT", positions: [1] },
      { status: "RETRY", positions: [2], attempts: 2, firstAttemptHoursAgo: 25 },
    ]);
    await setRecipients(c.id, [1], "SENT");

    const res = await h.deliver(c.body);

    expect(res.body).toMatchObject({ escalated: 1, completed: "COMPLETED_WITH_ERRORS" });
    expect(h.rearms).toHaveLength(0);
  });
});
