import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/api/app.js";
import { NON_RETRYABLE_HEADER, ROUTES } from "../../src/config/constants.js";
import { env } from "../../src/config/env.js";
import { db } from "../../src/db/index.js";
import { MockBatchEmailSender } from "../../src/services/email/mock-adapter.js";
import { createControlPlaneFixtures } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";
import { signLikeQStash } from "../helpers/qstash-signature.js";

/**
 * POST /internal/jobs/send-chunk end to end: signed request in, database state
 * out, with the mock Resend sender. Contract: DISPATCH_FLOW s3, s5, s8.
 */

const available = await databaseAvailable();

const PATH = ROUTES.INTERNAL_JOBS.SEND_CHUNK;
const URL = `${env.APP_BASE_URL}${PATH}`;

describe.skipIf(!available)("send-chunk handler against real Postgres", () => {
  const f = createControlPlaneFixtures("send-chunk");

  beforeAll(() => f.setup());
  afterAll(() => f.teardown());

  function appWith(sender: MockBatchEmailSender) {
    return createApp({
      internal: {
        sendChunk: {
          db,
          sender,
          senderDefaults: { name: "ECX 7.0 Team", email: "noreply@ecx.com.ng" },
          appBaseUrl: env.APP_BASE_URL,
          sleep: async () => {},
        },
      },
    });
  }

  function deliver(app: ReturnType<typeof appWith>, body: Record<string, unknown> | string) {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    return request(app)
      .post(PATH)
      .set("Content-Type", "application/json")
      .set("Upstash-Signature", signLikeQStash({ signingKey: env.QSTASH_CURRENT_SIGNING_KEY, url: URL, body: raw }))
      .send(raw);
  }

  /** A SENDING campaign with one QUEUED chunk holding all its recipients, as dispatch leaves it. */
  async function queuedChunk(recipients = 3, campaignStatus = "SENDING") {
    const campaign = await f.createCampaign({ recipients, status: campaignStatus });
    const chunkId = randomUUID();
    await f.sql`
      insert into dispatch_chunks (id, campaign_id, chunk_index, recipient_ids, status, idempotency_key, recipient_count)
      select ${chunkId}, ${campaign.id}, 0, array_agg(id order by position), 'QUEUED',
             ${`ecx/${campaign.id}/chunk-${chunkId}`}, count(*)
      from campaign_recipients where campaign_id = ${campaign.id}
    `;
    return { ...campaign, chunkId, body: { campaignId: campaign.id, chunkId } };
  }

  const chunk = async (id: string) =>
    (
      await f.sql<
        {
          status: string;
          send_set: string[] | null;
          attempt_count: number;
          attempt_log: { outcome: string; returned_status: number }[];
          last_provider_status: number | null;
          next_attempt_at: Date | null;
          first_attempt_at: Date | null;
          lease_until: Date | null;
        }[]
      >`select status, send_set, attempt_count, attempt_log, last_provider_status, next_attempt_at,
               first_attempt_at, lease_until
        from dispatch_chunks where id = ${id}`
    )[0]!;

  const recipients = (campaignId: string) =>
    f.sql<{ position: number; status: string; resend_message_id: string | null; error_code: string | null }[]>`
      select position, status, resend_message_id, error_code
      from campaign_recipients where campaign_id = ${campaignId} order by position
    `;

  const counters = async (campaignId: string) =>
    (
      await f.sql<{ status: string; sent_count: number; failed_count: number; last_error: string | null }[]>`
        select status, sent_count, failed_count, last_error from campaigns where id = ${campaignId}
      `
    )[0]!;

  it("sends the chunk and commits recipients, message IDs, counters and the attempt", async () => {
    const sender = new MockBatchEmailSender();
    const c = await queuedChunk(3);

    const res = await deliver(appWith(sender), c.body);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: "committed", sent: 3, failed: 0, chunkCommitted: true });

    expect(sender.calls).toHaveLength(1);
    expect(sender.calls[0]!.idempotencyKey).toBe(`ecx/${c.id}/chunk-${c.chunkId}`);
    const first = sender.calls[0]!.emails[0]!;
    expect(first.to).toEqual([c.email(1)]);
    expect(first.tags).toEqual(expect.arrayContaining([{ name: "campaign_id", value: c.id }]));
    expect(first.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");

    const row = await chunk(c.chunkId);
    expect(row.status).toBe("SENT");
    expect(row.send_set).toHaveLength(3);
    expect(row.lease_until).toBeNull();
    expect(row.attempt_log).toEqual([expect.objectContaining({ outcome: "committed", returned_status: 200 })]);

    const rows = await recipients(c.id);
    expect(rows.every((r) => r.status === "SENT" && r.resend_message_id)).toBe(true);
    expect(await counters(c.id)).toMatchObject({ sent_count: 3, failed_count: 0 });
  });

  describe("sender", () => {
    it("sends from the campaign's own sender and reply-to when it has them", async () => {
      const sender = new MockBatchEmailSender();
      const c = await queuedChunk(2);
      await f.sql`
        update campaigns
        set from_name = 'ECX Interviews Desk', from_email = 'interviews@ecx.com.ng', reply_to_email = 'coordinator@gmail.com'
        where id = ${c.id}
      `;

      expect((await deliver(appWith(sender), c.body)).status).toBe(200);

      for (const email of sender.calls[0]!.emails) {
        expect(email.from).toBe('"ECX Interviews Desk" <interviews@ecx.com.ng>');
        expect(email.replyTo).toBe("coordinator@gmail.com");
      }
    });

    it("falls back to the default sender, and to no reply-to, when the campaign and track set none", async () => {
      const sender = new MockBatchEmailSender();
      const c = await queuedChunk(1);

      expect((await deliver(appWith(sender), c.body)).status).toBe(200);

      const email = sender.calls[0]!.emails[0]!;
      expect(email.from).toBe('"ECX 7.0 Team" <noreply@ecx.com.ng>');
      expect(email.replyTo).toBeUndefined();
    });

    it("uses the track's default reply-to when the campaign leaves reply-to unset", async () => {
      const sender = new MockBatchEmailSender();
      const c = await queuedChunk(1);
      await f.sql`update tracks set default_reply_to = 'track-desk@ecx.com.ng' where id = ${f.ids.trackA}`;
      try {
        // Only the name is the campaign's own: the address stays the default.
        await f.sql`update campaigns set from_name = 'Admissions' where id = ${c.id}`;

        expect((await deliver(appWith(sender), c.body)).status).toBe(200);

        const email = sender.calls[0]!.emails[0]!;
        expect(email.from).toBe('"Admissions" <noreply@ecx.com.ng>');
        expect(email.replyTo).toBe("track-desk@ecx.com.ng");
      } finally {
        await f.sql`update tracks set default_reply_to = null where id = ${f.ids.trackA}`;
      }
    });
  });

  it("acknowledges a duplicate delivery of a SENT chunk without calling Resend", async () => {
    const sender = new MockBatchEmailSender();
    const c = await queuedChunk(2);
    const app = appWith(sender);
    await deliver(app, c.body);

    const res = await deliver(app, c.body);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: "committed", duplicate: true });
    expect(sender.calls).toHaveLength(1);
    expect(await counters(c.id)).toMatchObject({ sent_count: 2 });
  });

  it.each([
    ["PAUSED", "HELD"],
    ["PAUSED_ERROR", "HELD"],
    ["CANCELLED", "CANCELLED"],
  ])("a %s campaign leaves the chunk %s, answers 200 and sends nothing", async (campaignStatus, chunkStatus) => {
    const sender = new MockBatchEmailSender();
    const c = await queuedChunk(2, campaignStatus);

    const res = await deliver(appWith(sender), c.body);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: "campaign-halted", chunkStatus });
    expect((await chunk(c.chunkId)).status).toBe(chunkStatus);
    expect(sender.calls).toHaveLength(0);
  });

  it("answers 503 with Retry-After while another invocation holds the lease", async () => {
    const sender = new MockBatchEmailSender();
    const c = await queuedChunk(2);
    await f.sql`update dispatch_chunks set status = 'SENDING', lease_until = now() + interval '60 seconds' where id = ${c.chunkId}`;

    const res = await deliver(appWith(sender), c.body);

    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("30");
    expect(sender.calls).toHaveLength(0);
  });

  it("reclaims a chunk whose lease expired, because its handler died", async () => {
    const sender = new MockBatchEmailSender();
    const c = await queuedChunk(2);
    await f.sql`update dispatch_chunks set status = 'SENDING', lease_until = now() - interval '1 second' where id = ${c.chunkId}`;

    const res = await deliver(appWith(sender), c.body);

    expect(res.status).toBe(200);
    expect((await chunk(c.chunkId)).status).toBe("SENT");
  });

  it("drops a recipient suppressed since upload and sends to the rest", async () => {
    const sender = new MockBatchEmailSender();
    const c = await queuedChunk(3);
    await f.suppress(c.email(2));

    const res = await deliver(appWith(sender), c.body);

    expect(res.status).toBe(200);
    expect(sender.calls[0]!.emails.map((e) => e.to[0])).toEqual([c.email(1), c.email(3)]);
    expect((await recipients(c.id)).map((r) => r.status)).toEqual(["SENT", "SUPPRESSED", "SENT"]);
    expect((await chunk(c.chunkId)).send_set).toHaveLength(2);
    expect(await counters(c.id)).toMatchObject({ sent_count: 2 });
  });

  it("retries with a byte-identical payload under the same key after a 5xx", async () => {
    const sender = new MockBatchEmailSender({ script: [{ kind: "unavailable", status: 503, message: "down" }] });
    const c = await queuedChunk(2);
    const app = appWith(sender);

    const failed = await deliver(app, c.body);
    expect(failed.status).toBe(503);
    const between = await chunk(c.chunkId);
    expect(between).toMatchObject({ status: "RETRY", last_provider_status: 503, lease_until: null });

    const res = await deliver(app, c.body);

    expect(res.status).toBe(200);
    const [a, b] = sender.calls;
    expect(b!.idempotencyKey).toBe(a!.idempotencyKey);
    expect(JSON.stringify(b!.emails)).toBe(JSON.stringify(a!.emails));
    const after = await chunk(c.chunkId);
    expect(after.attempt_count).toBe(2);
    expect(after.first_attempt_at).toEqual(between.first_attempt_at);
    expect(after.attempt_log.map((e) => e.outcome)).toEqual(["provider-unavailable", "committed"]);
  });

  it("never moves a recipient backwards: a webhook that delivered it first wins", async () => {
    const sender = new MockBatchEmailSender({ script: [{ kind: "unavailable", status: null, message: "timeout" }] });
    const c = await queuedChunk(2);
    const app = appWith(sender);
    await deliver(app, c.body); // freezes the send set, then fails

    await f.sql`update campaign_recipients set status = 'DELIVERED' where campaign_id = ${c.id} and position = 1`;
    const res = await deliver(app, c.body);

    expect(res.status).toBe(200);
    const rows = await recipients(c.id);
    expect(rows.map((r) => r.status)).toEqual(["DELIVERED", "SENT"]);
    // Still given its message ID, the webhook receiver's fallback mapping key.
    expect(rows[0]!.resend_message_id).toBeTruthy();
    expect(await counters(c.id)).toMatchObject({ sent_count: 1 });
  });

  it("answers 429 with Retry-After on a rate limit and schedules the chunk for retry", async () => {
    const sender = new MockBatchEmailSender({ script: [{ kind: "rate-limited", retryAfterSeconds: 7 }] });
    const c = await queuedChunk(2);

    const res = await deliver(appWith(sender), c.body);

    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("7");
    const row = await chunk(c.chunkId);
    expect(row).toMatchObject({ status: "RETRY", last_provider_status: 429 });
    expect(row.next_attempt_at).not.toBeNull();
  });

  it("pauses the whole campaign on 401/403, holds the chunk and consumes the message", async () => {
    const sender = new MockBatchEmailSender({ script: [{ kind: "unauthorized", status: 403, message: "domain not verified" }] });
    const c = await queuedChunk(2);

    const res = await deliver(appWith(sender), c.body);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: "campaign-halted", chunkStatus: "HELD" });
    expect(await counters(c.id)).toMatchObject({ status: "PAUSED_ERROR", last_error: "Resend 403: domain not verified" });
    expect((await chunk(c.chunkId)).status).toBe("HELD");
    expect((await recipients(c.id)).every((r) => r.status === "PENDING")).toBe(true);
  });

  it("stops retries with 489 and marks the chunk NEEDS_REVIEW on an idempotency conflict", async () => {
    const sender = new MockBatchEmailSender({ script: [{ kind: "needs-review", status: 409, message: "key reused" }] });
    const c = await queuedChunk(2);

    const res = await deliver(appWith(sender), c.body);

    expect(res.status).toBe(489);
    expect(res.headers[NON_RETRYABLE_HEADER.toLowerCase()]).toBe("true");
    expect((await chunk(c.chunkId)).status).toBe("NEEDS_REVIEW");
  });

  it("bisects a rejected batch: the bad address FAILS, everyone else is SENT", async () => {
    const sender = new MockBatchEmailSender();
    const c = await queuedChunk(5);
    await f.sql`
      update campaign_recipients set email = ${`bad-${c.chunkId.slice(0, 8)}@reject.invalid`}
      where campaign_id = ${c.id} and position = 4
    `;

    const res = await deliver(appWith(sender), c.body);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: "committed", sent: 4, failed: 1, bisected: true });
    const rows = await recipients(c.id);
    expect(rows.map((r) => r.status)).toEqual(["SENT", "SENT", "SENT", "FAILED", "SENT"]);
    expect(rows[3]!.error_code).toBe("PROVIDER_REJECTED");
    expect((await chunk(c.chunkId)).status).toBe("SENT");
    expect(await counters(c.id)).toMatchObject({ sent_count: 4, failed_count: 1 });
  });

  it("refuses, without retry, a chunk that does not belong to the named campaign", async () => {
    const sender = new MockBatchEmailSender();
    const c = await queuedChunk(1);

    const res = await deliver(appWith(sender), { campaignId: randomUUID(), chunkId: c.chunkId });

    expect(res.status).toBe(489);
    expect((await chunk(c.chunkId)).status).toBe("QUEUED");
    expect(sender.calls).toHaveLength(0);
  });

  it("refuses, without retry, a signed body that is not a job payload", async () => {
    const res = await deliver(appWith(new MockBatchEmailSender()), { chunkId: "not-a-uuid" });

    expect(res.status).toBe(489);
    expect(res.body.result).toBe("non-retryable");
  });

  describe("ambiguity window (DISPATCH_FLOW s4)", () => {
    /** Puts the chunk in `status`, first attempted `hours` ago. */
    const age = (chunkId: string, status: string, hours: number, leaseSeconds: number | null = null) =>
      f.sql`
        update dispatch_chunks
        set status = ${status}, attempt_count = 2, last_error = 'Resend 503',
            first_attempt_at = now() - ${hours}::numeric * interval '1 hour',
            lease_until = case when ${leaseSeconds}::int is null then null
                               else now() + make_interval(secs => ${leaseSeconds ?? 0}) end
        where id = ${chunkId}
      `;

    it("refuses a chunk first attempted past the window: NEEDS_REVIEW, 489, nothing sent", async () => {
      const sender = new MockBatchEmailSender();
      const c = await queuedChunk(2);
      await age(c.chunkId, "RETRY", 23.5);

      const res = await deliver(appWith(sender), c.body);

      expect(res.status).toBe(489);
      expect(res.body).toMatchObject({ result: "non-retryable", reason: "NEEDS_REVIEW" });
      expect(sender.calls).toHaveLength(0);
      const row = await f.sql<{ status: string; last_error: string; attempt_count: number }[]>`
        select status, last_error, attempt_count from dispatch_chunks where id = ${c.chunkId}`;
      expect(row[0]).toMatchObject({ status: "NEEDS_REVIEW", attempt_count: 2 });
      expect(row[0]!.last_error).toContain("Last error: Resend 503");
      expect((await recipients(c.id)).every((r) => r.status === "PENDING")).toBe(true);
    });

    it("also refuses a SENDING chunk whose lease expired past the window", async () => {
      const sender = new MockBatchEmailSender();
      const c = await queuedChunk(1);
      await age(c.chunkId, "SENDING", 30, -10);

      const res = await deliver(appWith(sender), c.body);

      expect(res.status).toBe(489);
      expect((await chunk(c.chunkId)).status).toBe("NEEDS_REVIEW");
      expect(sender.calls).toHaveLength(0);
    });

    it("leaves a live lease past the window to its holder (503, not escalated)", async () => {
      const sender = new MockBatchEmailSender();
      const c = await queuedChunk(1);
      await age(c.chunkId, "SENDING", 30, 90);

      const res = await deliver(appWith(sender), c.body);

      expect(res.status).toBe(503);
      expect((await chunk(c.chunkId)).status).toBe("SENDING");
    });

    it("still retries a chunk inside the window", async () => {
      const sender = new MockBatchEmailSender();
      const c = await queuedChunk(1);
      await age(c.chunkId, "RETRY", 22);

      const res = await deliver(appWith(sender), c.body);

      expect(res.status).toBe(200);
      expect(sender.calls).toHaveLength(1);
      expect((await chunk(c.chunkId)).status).toBe("SENT");
    });
  });

  it("rejects an unsigned request before doing anything", async () => {
    const sender = new MockBatchEmailSender();
    const c = await queuedChunk(1);

    const res = await request(appWith(sender)).post(PATH).set("Content-Type", "application/json").send(JSON.stringify(c.body));

    expect(res.status).toBe(401);
    expect((await chunk(c.chunkId)).status).toBe("QUEUED");
  });
});
