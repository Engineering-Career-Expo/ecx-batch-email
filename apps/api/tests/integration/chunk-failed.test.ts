import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/api/app.js";
import { NON_RETRYABLE_HEADER, ROUTES } from "../../src/config/constants.js";
import { env } from "../../src/config/env.js";
import { db } from "../../src/db/index.js";
import { createControlPlaneFixtures } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";
import { signLikeQStash } from "../helpers/qstash-signature.js";

/**
 * POST /internal/jobs/chunk-failed end to end: a signed QStash failure
 * callback in, database state out. Contract: PRD v2 s3.4 "Final failure".
 */

const available = await databaseAvailable();

const PATH = ROUTES.INTERNAL_JOBS.CHUNK_FAILED;
const URL = `${env.APP_BASE_URL}${PATH}`;
const b64 = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64");

describe.skipIf(!available)("chunk-failed handler against real Postgres", () => {
  const f = createControlPlaneFixtures("chunk-failed");

  beforeAll(() => f.setup());
  afterAll(() => f.teardown());

  const app = createApp({ internal: { chunkFailed: { db, now: () => Date.parse("2026-12-15T10:00:00.000Z") } } });

  function deliver(body: Record<string, unknown> | string) {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    return request(app)
      .post(PATH)
      .set("Content-Type", "application/json")
      .set("Upstash-Signature", signLikeQStash({ signingKey: env.QSTASH_CURRENT_SIGNING_KEY, url: URL, body: raw }))
      .send(raw);
  }

  /** The callback QStash sends once a send-chunk message gives up (Upstash docs, "Callbacks"). */
  function callback(c: { id: string; chunkId: string; messageId: string }, overrides: Record<string, unknown> = {}) {
    return {
      status: 503,
      header: { "Content-Type": ["application/json"] },
      body: b64({ result: "provider-unavailable", providerStatus: 503 }),
      retried: 3,
      maxRetries: 3,
      dlqId: "1765792800000-0",
      sourceMessageId: c.messageId,
      url: `${env.APP_BASE_URL}${ROUTES.INTERNAL_JOBS.SEND_CHUNK}`,
      method: "POST",
      sourceHeader: {},
      sourceBody: b64({ campaignId: c.id, chunkId: c.chunkId }),
      ...overrides,
    };
  }

  /** A SENDING campaign with one chunk holding all its recipients, in `status`, with a stored message ID. */
  async function chunkIn(status: string, opts: { recipients?: number; leaseIn?: number; lastError?: string } = {}) {
    const campaign = await f.createCampaign({ recipients: opts.recipients ?? 3, status: "SENDING" });
    const chunkId = randomUUID();
    const messageId = `msg_${chunkId}`;
    await f.sql`
      insert into dispatch_chunks (id, campaign_id, chunk_index, recipient_ids, status, idempotency_key,
                                   recipient_count, qstash_message_id, attempt_count, last_error, last_provider_status,
                                   lease_until)
      select ${chunkId}, ${campaign.id}, 0, array_agg(id order by position), ${status},
             ${`ecx/${campaign.id}/chunk-${chunkId}`}, count(*), ${messageId}, 4, ${opts.lastError ?? null}, 503,
             case when ${opts.leaseIn ?? null}::int is null then null
                  else now() + make_interval(secs => ${opts.leaseIn ?? 0}) end
      from campaign_recipients where campaign_id = ${campaign.id}
    `;
    return { ...campaign, chunkId, messageId };
  }

  const chunkRow = async (id: string) =>
    (
      await f.sql<{ status: string; last_error: string | null; lease_until: Date | null; attempt_log: Record<string, unknown>[] }[]>`
        select status, last_error, lease_until, attempt_log from dispatch_chunks where id = ${id}
      `
    )[0]!;

  const recipients = (campaignId: string) =>
    f.sql<{ position: number; status: string; error_code: string | null }[]>`
      select position, status, error_code from campaign_recipients where campaign_id = ${campaignId} order by position
    `;

  const failedCount = async (campaignId: string) =>
    (await f.sql<{ failed_count: number }[]>`select failed_count from campaigns where id = ${campaignId}`)[0]!.failed_count;

  it("fails a RETRY chunk QStash gave up on, with its pending recipients and the counter", async () => {
    const c = await chunkIn("RETRY", { lastError: "Resend 503: upstream unavailable" });

    const res = await deliver(callback(c));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: "committed", chunkStatus: "FAILED", recipientsFailed: 3 });

    const row = await chunkRow(c.chunkId);
    expect(row.status).toBe("FAILED");
    expect(row.last_error).toContain("after 3 retries (last response HTTP 503)");
    expect(row.last_error).toContain("Before that: Resend 503: upstream unavailable");
    expect(row.attempt_log.at(-1)).toMatchObject({
      n: 4,
      outcome: "qstash-exhausted",
      provider_status: 503,
      returned_status: 503,
      at: "2026-12-15T10:00:00.000Z",
    });

    expect((await recipients(c.id)).every((r) => r.status === "FAILED" && r.error_code === "CHUNK_FAILED")).toBe(true);
    expect(await failedCount(c.id)).toBe(3);
  });

  it("moves only PENDING recipients: suppressed, cancelled and already-sent ones keep their state", async () => {
    const c = await chunkIn("RETRY", { recipients: 4 });
    await f.sql`update campaign_recipients set status = 'SUPPRESSED' where campaign_id = ${c.id} and position = 2`;
    await f.sql`update campaign_recipients set status = 'DELIVERED' where campaign_id = ${c.id} and position = 3`;

    const res = await deliver(callback(c));

    expect(res.body).toMatchObject({ recipientsFailed: 2 });
    expect((await recipients(c.id)).map((r) => r.status)).toEqual(["FAILED", "SUPPRESSED", "DELIVERED", "FAILED"]);
    expect(await failedCount(c.id)).toBe(2);
  });

  it("fails a QUEUED chunk and a SENDING chunk whose lease has expired", async () => {
    const queued = await chunkIn("QUEUED");
    const dead = await chunkIn("SENDING", { leaseIn: -30 });

    expect((await deliver(callback(queued))).body).toMatchObject({ chunkStatus: "FAILED" });
    expect((await deliver(callback(dead))).body).toMatchObject({ chunkStatus: "FAILED" });
    expect((await chunkRow(dead.chunkId)).lease_until).toBeNull();
  });

  it("leaves a chunk inside a live lease to the invocation holding it", async () => {
    const c = await chunkIn("SENDING", { leaseIn: 90 });

    const res = await deliver(callback(c));

    expect(res.body).toMatchObject({ ignored: "LEASE_HELD", chunkStatus: "SENDING" });
    expect((await chunkRow(c.chunkId)).status).toBe("SENDING");
    expect(await failedCount(c.id)).toBe(0);
  });

  it.each(["SENT", "FAILED", "NEEDS_REVIEW", "CANCELLED", "HELD"])(
    "acknowledges a callback for a %s chunk without changing it (send-chunk settled it, e.g. after a 489)",
    async (status) => {
      const c = await chunkIn(status);

      const res = await deliver(callback(c, { status: 489, body: b64({ result: "non-retryable", reason: "NEEDS_REVIEW" }) }));

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ignored: "CHUNK_ALREADY_SETTLED", chunkStatus: status });
      expect((await chunkRow(c.chunkId)).status).toBe(status);
      expect((await recipients(c.id)).every((r) => r.status === "PENDING")).toBe(true);
    }
  );

  it("is idempotent: a second callback for the same message changes nothing", async () => {
    const c = await chunkIn("RETRY");
    await deliver(callback(c));

    const res = await deliver(callback(c));

    expect(res.body).toMatchObject({ ignored: "CHUNK_ALREADY_SETTLED", chunkStatus: "FAILED" });
    expect(await failedCount(c.id)).toBe(3);
  });

  it("ignores a message that is no longer the chunk's current one, so a live republish is not failed", async () => {
    const c = await chunkIn("QUEUED");

    const res = await deliver(callback({ ...c, messageId: "msg_an_older_message" }));

    expect(res.body).toMatchObject({ ignored: "SUPERSEDED_MESSAGE", chunkStatus: "QUEUED" });
    expect((await chunkRow(c.chunkId)).status).toBe("QUEUED");
  });

  it("does not settle anything when QStash omits the source message ID", async () => {
    const c = await chunkIn("RETRY");
    const body = callback(c);
    delete (body as Partial<typeof body>).sourceMessageId;

    const res = await deliver(body);

    expect(res.body).toMatchObject({ ignored: "NO_SOURCE_MESSAGE_ID" });
    expect((await chunkRow(c.chunkId)).status).toBe("RETRY");
  });

  it("acknowledges a callback for a chunk or campaign that does not exist", async () => {
    const c = await chunkIn("RETRY");
    expect((await deliver(callback({ ...c, chunkId: randomUUID() }))).body).toMatchObject({ ignored: "CHUNK_NOT_FOUND" });
    expect((await deliver(callback({ ...c, id: randomUUID() }))).body).toMatchObject({ ignored: "CAMPAIGN_NOT_FOUND" });
  });

  it.each([
    ["a body that is not JSON", "not json", "CALLBACK_NOT_JSON"],
    ["a callback without sourceBody", JSON.stringify({ status: 500 }), "INVALID_CALLBACK"],
    ["a sourceBody that is not JSON", JSON.stringify({ sourceBody: b64("nope") }), "SOURCE_BODY_NOT_JSON"],
    ["a sourceBody without chunk IDs", JSON.stringify({ sourceBody: b64({ campaignId: "x" }) }), "INVALID_SOURCE_BODY"],
  ])("answers 489 to %s", async (_label, raw, reason) => {
    const res = await deliver(raw);
    expect(res.status).toBe(489);
    expect(res.headers[NON_RETRYABLE_HEADER.toLowerCase()]).toBe("true");
    expect(res.body).toMatchObject({ result: "non-retryable", reason });
  });

  it("rejects an unsigned callback", async () => {
    const res = await request(app).post(PATH).set("Content-Type", "application/json").send("{}");
    expect(res.status).toBe(401);
  });
});
