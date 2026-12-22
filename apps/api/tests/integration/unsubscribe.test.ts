import { createHmac, randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "../../src/config/env.js";
import { createUnsubscribeToken } from "../../src/lib/tokens.js";
import { createControlPlaneFixtures } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";

/**
 * Public one-click unsubscribe, /api/v1/unsubscribe?token=…, against real
 * Postgres. No bearer token anywhere in this file: the endpoint must work
 * from a mail client with no session (PRD v2 s9.5).
 */

const available = await databaseAvailable();
const f = createControlPlaneFixtures("unsubscribe");
const { principals } = f;
const sql = f.sql;
const PATH = "/api/v1/unsubscribe";

let app: Express;
const touchedEmails: string[] = [];

type Recipient = { id: string; campaignId: string; email: string };

async function recipient(): Promise<Recipient> {
  const campaign = await f.createCampaign({ recipients: 1, status: "SENDING" });
  const [row] = await sql<{ id: string; email: string }[]>`
    select id, email from campaign_recipients where campaign_id = ${campaign.id}
  `;
  touchedEmails.push(row!.email);
  return { id: row!.id, email: row!.email, campaignId: campaign.id };
}

const tokenFor = (r: Pick<Recipient, "id" | "campaignId">) =>
  createUnsubscribeToken({ campaignId: r.campaignId, recipientId: r.id });

/** Exactly what Gmail/Yahoo send for RFC 8058 one-click. */
const oneClick = (token: string) =>
  request(app)
    .post(PATH)
    .query({ token })
    .set("content-type", "application/x-www-form-urlencoded")
    .send("List-Unsubscribe=One-Click");

const suppressionRows = (email: string) =>
  sql<{ reason: string; source_campaign_id: string | null; source_recipient_id: string | null; created_by: string | null; removed_at: Date | null }[]>`
    select reason, source_campaign_id, source_recipient_id, created_by, removed_at
    from suppression_list where email = ${email} order by created_at
  `;

describe.skipIf(!available)("one-click unsubscribe", () => {
  beforeAll(async () => {
    await f.setup();
    ({ app } = f.harness());
  });

  afterAll(async () => {
    if (touchedEmails.length > 0) await sql`delete from suppression_list where email in ${sql(touchedEmails)}`;
    await f.teardown();
  });

  describe("GET (link click)", () => {
    it("shows a confirmation page that posts back with the token, and writes nothing", async () => {
      const r = await recipient();
      const token = tokenFor(r);

      const res = await request(app).get(PATH).query({ token });

      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toMatch(/^text\/html/);
      expect(res.text).toContain('<form method="post"');
      expect(res.text).toContain(`action="?token=${encodeURIComponent(token)}"`);
      // Link scanners GET every URL: a GET must never unsubscribe anyone.
      expect(await suppressionRows(r.email)).toHaveLength(0);
    });

    it("answers 400 with an HTML page for a missing, tampered or repeated token", async () => {
      const r = await recipient();
      const token = tokenFor(r);
      const [payload] = token.split(".");

      for (const query of [{}, { token: `${payload}.forged` }, { token: [token, token] }]) {
        const res = await request(app).get(PATH).query(query);
        expect(res.status, JSON.stringify(query)).toBe(400);
        expect(res.headers["content-type"]).toMatch(/^text\/html/);
      }
    });
  });

  describe("POST (one-click)", () => {
    it("suppresses the recipient's address with reason UNSUBSCRIBE and its source", async () => {
      const r = await recipient();

      const res = await oneClick(tokenFor(r));

      expect(res.status).toBe(200);
      expect(res.text).toContain("You are unsubscribed");
      expect(await suppressionRows(r.email)).toEqual([
        { reason: "UNSUBSCRIBE", source_campaign_id: r.campaignId, source_recipient_id: r.id, created_by: null, removed_at: null },
      ]);
    });

    // Concurrency at the insert itself is proven in suppression.test.ts with a
    // pooled client; this app's client is max: 1, so these run in turn.
    it("is idempotent: repeated posts leave exactly one row", async () => {
      const r = await recipient();
      const token = tokenFor(r);

      const results = [];
      for (let i = 0; i < 3; i++) results.push(await oneClick(token));

      expect(results.map((x) => x.status)).toEqual([200, 200, 200]);
      expect(await suppressionRows(r.email)).toHaveLength(1);
    });

    it("works from the confirmation page's own form post, with no body", async () => {
      const r = await recipient();
      const res = await request(app).post(PATH).query({ token: tokenFor(r) });

      expect(res.status).toBe(200);
      expect(await suppressionRows(r.email)).toHaveLength(1);
    });

    it("keeps an existing suppression's reason rather than adding a second row", async () => {
      const r = await recipient();
      await sql`insert into suppression_list (email, reason) values (${r.email}, 'HARD_BOUNCE')`;

      const res = await oneClick(tokenFor(r));

      expect(res.status).toBe(200);
      expect((await suppressionRows(r.email)).map((row) => row.reason)).toEqual(["HARD_BOUNCE"]);
    });

    it("suppresses again after an earlier suppression was lifted", async () => {
      const r = await recipient();
      await sql`insert into suppression_list (email, reason, removed_at) values (${r.email}, 'MANUAL', now())`;

      await oneClick(tokenFor(r));

      const rows = await suppressionRows(r.email);
      expect(rows).toHaveLength(2);
      expect(rows.filter((row) => row.removed_at === null).map((row) => row.reason)).toEqual(["UNSUBSCRIBE"]);
    });

    // test-send signs its link with the tester's user id, which matches no
    // recipient; clicking it must not suppress anyone.
    it("answers 200 but writes nothing for a test-send link", async () => {
      const r = await recipient();

      const res = await oneClick(createUnsubscribeToken({ campaignId: r.campaignId, recipientId: principals.admin.id }));

      expect(res.status).toBe(200);
      expect(res.text).toContain("You are unsubscribed");
      expect(await suppressionRows(r.email)).toHaveLength(0);
      expect(await suppressionRows(principals.admin.email)).toHaveLength(0);
    });

    // The token binds both ids. A genuine token whose recipient belongs to a
    // different campaign must not act on that recipient.
    it("does not act on a recipient from another campaign", async () => {
      const a = await recipient();
      const b = await recipient();

      const res = await oneClick(createUnsubscribeToken({ campaignId: a.campaignId, recipientId: b.id }));

      expect(res.status).toBe(200);
      expect(await suppressionRows(a.email)).toHaveLength(0);
      expect(await suppressionRows(b.email)).toHaveLength(0);
    });

    it("rejects a forged or malformed token with 400 and writes nothing", async () => {
      const r = await recipient();
      const [, signature] = tokenFor(r).split(".");
      const otherPayload = Buffer.from(`${r.campaignId}:${randomUUID()}`, "utf8").toString("base64url");

      for (const token of [`${otherPayload}.${signature}`, "garbage", "a".repeat(600)]) {
        const res = await oneClick(token);
        expect(res.status).toBe(400);
        expect(res.text).toContain("invalid or incomplete");
      }
      expect(await suppressionRows(r.email)).toHaveLength(0);
    });

    // Correctly signed but not UUIDs: must be a 400, never a Postgres 22P02 500.
    it("answers 400, not 500, for a correctly signed token with non-UUID ids", async () => {
      const payload = Buffer.from("camp-1:rec-1", "utf8").toString("base64url");
      const signature = createHmac("sha256", env.UNSUBSCRIBE_TOKEN_SECRET).update(payload).digest("base64url");

      expect((await oneClick(`${payload}.${signature}`)).status).toBe(400);
    });

    it("ignores any bearer token: the signed link is the only credential", async () => {
      const r = await recipient();
      const res = await oneClick(tokenFor(r)).set("authorization", "Bearer not-a-real-token");

      expect(res.status).toBe(200);
      expect(await suppressionRows(r.email)).toHaveLength(1);
    });
  });

  it("hardens every response: no caching, no referrer, no framing, no scripts", async () => {
    const r = await recipient();
    const responses = [
      await request(app).get(PATH).query({ token: tokenFor(r) }),
      await request(app).get(PATH),
      await oneClick(tokenFor(r)),
    ];

    for (const res of responses) {
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["x-robots-tag"]).toContain("noindex");
      expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(res.text).not.toContain("<script");
    }
  });
});
