import { randomUUID } from "node:crypto";
import type { Express } from "express";
import { drizzle } from "drizzle-orm/postgres-js";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../../src/db/index.js";
import { encodeCursor } from "../../src/lib/keyset-cursor.js";
import { getCampaign } from "../../src/services/campaigns/crud.js";
import { createControlPlaneFixtures } from "../helpers/control-plane.js";
import { databaseAvailable, testSql } from "../helpers/db.js";

/**
 * Campaign CRUD, telemetry and recipient listing against real Postgres.
 *
 * campaigns is shared with other files running in parallel, so list assertions
 * filter on this run's own track (trackB) or check only this file's ids.
 */

const available = await databaseAvailable();
const f = createControlPlaneFixtures("crud");
const { ids, principals } = f;
const sql = f.sql;
const PATH = "/api/v1/campaigns";

type Who = "admin" | "lead";
let app: Express;
const apiCreated: string[] = [];
const extraTemplates: string[] = [];

const as = (who: Who) => ({
  get: (path: string, query: Record<string, string | number> = {}) =>
    request(app).get(path).query(query).set("authorization", f.bearer(who)),
  post: (path: string, body: unknown) => request(app).post(path).set("authorization", f.bearer(who)).send(body as object),
  patch: (path: string, body: unknown) => request(app).patch(path).set("authorization", f.bearer(who)).send(body as object),
  delete: (path: string) => request(app).delete(path).set("authorization", f.bearer(who)),
});

async function create(body: Record<string, unknown>, who: Who = "admin") {
  const res = await as(who).post(PATH, { templateId: ids.template, ...body });
  if (res.status === 201) apiCreated.push(res.body.campaign.id);
  return res;
}

/** A template that is not the fixture's generic PUBLISHED one. */
async function template(opts: { status: string; trackId: string | null; withVersion?: boolean }) {
  const id = randomUUID();
  await sql`
    insert into templates (id, name, subject, mjml_content, status, track_id)
    values (${id}, ${`crud template ${id.slice(0, 8)}`}, 'Hi', '<mjml></mjml>', ${opts.status}, ${opts.trackId})
  `;
  if (opts.withVersion ?? true) {
    await sql`
      insert into template_versions (template_id, version_number, subject, mjml_content, compiled_html)
      values (${id}, 1, 'Hi', '<mjml></mjml>', '<p>Hi</p>')
    `;
  }
  extraTemplates.push(id);
  return id;
}

const setStatus = (id: string, status: string) => sql`update campaigns set status = ${status} where id = ${id}`;

/** Follows nextCursor to the end, returning ids in order. */
async function walk(path: string, query: Record<string, string | number>): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const res = await as("admin").get(path, { ...query, ...(cursor ? { cursor } : {}) });
    expect(res.status).toBe(200);
    out.push(...res.body.items.map((item: { id: string }) => item.id));
    cursor = res.body.nextCursor ?? undefined;
    if (!cursor) return out;
  }
  throw new Error("pagination did not terminate");
}

describe.skipIf(!available)("campaign CRUD", () => {
  beforeAll(async () => {
    await f.setup();
    ({ app } = f.harness());
  });

  afterAll(async () => {
    // campaigns -> template_versions is ON DELETE RESTRICT: campaigns go first.
    if (apiCreated.length > 0) await sql`delete from campaigns where id in ${sql(apiCreated)}`;
    if (extraTemplates.length > 0) {
      await sql`delete from campaigns where template_version_id in (select id from template_versions where template_id in ${sql(extraTemplates)})`;
      await sql`delete from templates where id in ${sql(extraTemplates)}`;
    }
    await f.teardown();
  });

  describe("POST /campaigns", () => {
    it("creates a DRAFT campaign pinned to the template's latest version", async () => {
      const res = await create({ name: "  Interview invites  ", trackId: ids.trackA });

      expect(res.status).toBe(201);
      expect(res.body.campaign).toMatchObject({
        name: "Interview invites",
        status: "DRAFT",
        trackId: ids.trackA,
        templateVersionId: ids.v2,
        createdBy: { id: principals.admin.id, fullName: principals.admin.fullName },
        testSentAt: null,
        counters: { totalRecipients: 0, sent: 0, pending: 0 },
        chunks: { total: 0 },
      });
    });

    it("lets a TRACK_LEAD create only for their own track", async () => {
      expect((await create({ name: "Mine", trackId: ids.trackA }, "lead")).status).toBe(201);
      expect((await create({ name: "Theirs", trackId: ids.trackB }, "lead")).status).toBe(403);
      // Untracked campaigns are cross-cutting: ADMIN/CHAIRPERSON only.
      expect((await create({ name: "Untracked" }, "lead")).status).toBe(403);
      expect((await create({ name: "Untracked" }, "admin")).status).toBe(201);
    });

    it("rejects a template that is not usable for the campaign", async () => {
      const draft = await template({ status: "DRAFT", trackId: null });
      const otherTrack = await template({ status: "PUBLISHED", trackId: ids.trackB });
      const noVersion = await template({ status: "PUBLISHED", trackId: null, withVersion: false });

      const cases: Array<[Record<string, unknown>, string]> = [
        [{ templateId: draft }, "TEMPLATE_NOT_PUBLISHED"],
        [{ templateId: otherTrack, trackId: ids.trackA }, "TEMPLATE_TRACK_MISMATCH"],
        [{ templateId: noVersion }, "TEMPLATE_HAS_NO_VERSION"],
        [{ templateId: randomUUID() }, "TEMPLATE_NOT_FOUND"],
        [{ trackId: randomUUID() }, "TRACK_NOT_FOUND"],
      ];
      for (const [body, reason] of cases) {
        const res = await create({ name: "Bad", ...body });
        expect(res.status, reason).toBe(400);
        expect(res.body.error.details).toMatchObject({ reason });
      }
    });

    it("accepts a track-specific template on its own track", async () => {
      const own = await template({ status: "PUBLISHED", trackId: ids.trackB });
      expect((await create({ name: "Track template", templateId: own, trackId: ids.trackB })).status).toBe(201);
    });

    it("rejects malformed bodies with 400", async () => {
      for (const body of [
        { templateId: ids.template },
        { name: "", templateId: ids.template },
        { name: "x".repeat(201), templateId: ids.template },
        { name: "X", templateId: "not-a-uuid" },
        { name: "X", templateId: ids.template, status: "SENDING" },
      ]) {
        expect((await as("admin").post(PATH, body)).status, JSON.stringify(body)).toBe(400);
      }
    });
  });

  describe("POST /campaigns: sender", () => {
    const senderOf = async (id: string) =>
      (await sql<{ from_name: string | null; from_email: string | null; reply_to_email: string | null }[]>`
        select from_name, from_email, reply_to_email from campaigns where id = ${id}
      `)[0];

    it("stores the campaign's own sender, with both addresses lower-cased", async () => {
      const res = await create({
        name: "Custom sender",
        trackId: ids.trackA,
        fromName: "  ECX Interviews Desk  ",
        fromEmail: "  Interviews@ECX.com.NG ",
        replyToEmail: "Coordinator@Gmail.COM",
      });

      expect(res.status).toBe(201);
      expect(await senderOf(res.body.campaign.id)).toEqual({
        from_name: "ECX Interviews Desk",
        from_email: "interviews@ecx.com.ng",
        reply_to_email: "coordinator@gmail.com",
      });
    });

    // NULL is "use the default": DEFAULT_SENDER_* for from, the track's
    // default_reply_to for reply-to, resolved where the email is built.
    it("stores NULL for each field left out, null or blank, so the defaults apply", async () => {
      for (const sender of [
        {},
        { fromName: null, fromEmail: null, replyToEmail: null },
        { fromName: "  ", fromEmail: "", replyToEmail: " " },
      ]) {
        const res = await create({ name: "Default sender", ...sender });
        expect(res.status, JSON.stringify(sender)).toBe(201);
        expect(await senderOf(res.body.campaign.id)).toEqual({ from_name: null, from_email: null, reply_to_email: null });
      }
    });

    it("sets each field independently", async () => {
      const res = await create({ name: "Name only", fromName: "Admissions" });
      expect(await senderOf(res.body.campaign.id)).toEqual({ from_name: "Admissions", from_email: null, reply_to_email: null });
    });

    it("refuses a from address outside ALLOWED_SENDER_DOMAINS with 400, before creating anything", async () => {
      const name = `Bad sender ${randomUUID()}`;
      // Exact domain match only: a verified ecx.com.ng says nothing about its subdomains.
      for (const [fromEmail, domain] of [
        ["noreply@gmail.com", "gmail.com"],
        ["noreply@mail.ecx.com.ng", "mail.ecx.com.ng"],
        ["noreply@ECX.com.ng.evil.example", "ecx.com.ng.evil.example"],
      ]) {
        const res = await create({ name, fromEmail });

        expect(res.status, fromEmail).toBe(400);
        expect(res.body.error.details).toEqual({
          reason: "SENDER_DOMAIN_NOT_ALLOWED",
          domain,
          allowedDomains: ["ecx.com.ng"],
        });
      }
      expect(await sql`select 1 from campaigns where name = ${name}`).toHaveLength(0);
    });

    it("checks the domain case-insensitively", async () => {
      expect((await create({ name: "Upper domain", fromEmail: "noreply@ECX.COM.NG" })).status).toBe(201);
    });

    // Replies go to a person, often on a personal address; only the From
    // domain carries SPF/DKIM and so only it is gated.
    it("does not restrict the reply-to domain", async () => {
      expect((await create({ name: "Any reply-to", replyToEmail: "chair@yahoo.com" })).status).toBe(201);
    });

    it("skips the domain check when no allow-list is configured (never in production)", async () => {
      const { app: open } = f.harness({
        settings: {
          allowedSenderDomains: [],
          dnsReleaseGatePassed: true,
          enforceReleaseGate: false,
          senderName: "ECX 7.0 Team",
          senderEmail: "noreply@ecx.com.ng",
        },
      });
      const res = await request(open)
        .post(PATH)
        .set("authorization", f.bearer("admin"))
        .send({ name: "Open allow-list", templateId: ids.template, fromEmail: "anyone@example.org" });

      expect(res.status).toBe(201);
      apiCreated.push(res.body.campaign.id);
    });

    it("rejects malformed sender fields with 400", async () => {
      for (const sender of [
        { fromEmail: "not-an-email" },
        { fromEmail: "a@b" },
        { fromEmail: `${"a".repeat(250)}@ecx.com.ng` },
        { fromEmail: 42 },
        { replyToEmail: "nope" },
        // CR/LF in a display name is header injection.
        { fromName: "ECX\r\nBcc: victim@example.org" },
        { fromName: "ECX\u0000Team" },
        { fromName: "x".repeat(101) },
      ]) {
        const res = await create({ name: "Malformed sender", ...sender });
        expect(res.status, JSON.stringify(sender)).toBe(400);
      }
    });
  });

  describe("GET /campaigns", () => {
    it("shows a TRACK_LEAD only campaigns on their tracks", async () => {
      const a = (await create({ name: "A", trackId: ids.trackA })).body.campaign.id;
      const b = (await create({ name: "B", trackId: ids.trackB })).body.campaign.id;
      const none = (await create({ name: "None" })).body.campaign.id;

      const lead = new Set((await as("lead").get(PATH, { limit: 100, trackId: ids.trackA })).body.items.map((c: { id: string }) => c.id));
      expect(lead.has(a)).toBe(true);

      const leadB = await as("lead").get(PATH, { trackId: ids.trackB });
      expect(leadB.status).toBe(200);
      expect(leadB.body.items).toEqual([]);

      const leadAll = await walkAs("lead");
      expect(leadAll).toContain(a);
      expect(leadAll).not.toContain(b);
      expect(leadAll).not.toContain(none);
    });

    it("filters by status and track", async () => {
      const draft = (await create({ name: "Draft", trackId: ids.trackB })).body.campaign.id;
      const sending = (await create({ name: "Sending", trackId: ids.trackB })).body.campaign.id;
      await setStatus(sending, "SENDING");

      const res = await as("admin").get(PATH, { trackId: ids.trackB, status: "SENDING", limit: 100 });
      const got = res.body.items.map((c: { id: string }) => c.id);
      expect(got).toContain(sending);
      expect(got).not.toContain(draft);
    });

    // Regression guard for the cursor: rows created inside one millisecond
    // must all be returned, in order, at every page size.
    it("pages through rows created within the same millisecond without skipping any", async () => {
      const track = randomUUID();
      await sql`insert into tracks (id, name, slug, brand_primary_color) values (${track}, ${`micro ${track}`}, ${`micro-${track}`}, '#000000')`;
      try {
        const made: string[] = [];
        for (const us of ["700", "400", "400", "100"]) {
          const id = (await create({ name: `micro ${us}`, trackId: track })).body.campaign.id;
          await sql`update campaigns set created_at = ${`2026-03-01T12:00:00.123${us}Z`}::timestamptz where id = ${id}`;
          made.push(id);
        }
        const sameMicro = [made[1]!, made[2]!].sort().reverse();
        const expected = [made[0]!, ...sameMicro, made[3]!];

        for (const limit of [1, 2, 3, 100]) {
          expect(await walk(PATH, { trackId: track, limit })).toEqual(expected);
        }
      } finally {
        await sql`delete from campaigns where track_id = ${track}`;
        await sql`delete from tracks where id = ${track}`;
      }
    });

    it("rejects bad parameters with 400", async () => {
      for (const query of [
        { cursor: "nope" },
        { cursor: encodeCursor({ t: "2026-03-01T12:00:00.123Z", id: randomUUID() }) },
        { limit: 0 },
        { limit: 101 },
        { status: "DONE" },
        { trackId: "x" },
        { extra: 1 },
      ] as Record<string, string | number>[]) {
        expect((await as("admin").get(PATH, query)).status, JSON.stringify(query)).toBe(400);
      }
    });
  });

  describe("GET /campaigns/:id", () => {
    it("returns live counters derived from recipient statuses, never cached", async () => {
      const c = await f.createCampaign({ recipients: 6, status: "SENDING" });
      const statuses = ["PENDING", "SENT", "DELIVERED", "BOUNCED", "SUPPRESSED", "FAILED"];
      for (const [i, status] of statuses.entries()) {
        await sql`update campaign_recipients set status = ${status} where campaign_id = ${c.id} and position = ${i + 1}`;
      }

      const res = await as("admin").get(`${PATH}/${c.id}`);

      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.campaign.counters).toEqual({
        totalRecipients: 6,
        pending: 1,
        sent: 3,
        delivered: 1,
        bounced: 1,
        complained: 0,
        suppressed: 1,
        failed: 1,
        cancelled: 0,
      });
      expect(res.body.campaign.status).toBe("SENDING");
    });

    it("returns the stored sender and the last error", async () => {
      const sender = { fromName: "ECX Interviews", fromEmail: "interviews@ecx.com.ng", replyToEmail: "desk@ecx.com.ng" };
      const c = await f.createCampaign({ status: "PAUSED_ERROR", sender });
      await sql`update campaigns set last_error = 'Resend 403: domain not verified' where id = ${c.id}`;

      const res = await as("admin").get(`${PATH}/${c.id}`);
      expect(res.body.campaign).toMatchObject({ ...sender, lastError: "Resend 403: domain not verified" });
    });

    it("returns null, not the default, for sender fields the campaign does not set", async () => {
      const c = await f.createCampaign();
      const res = await as("admin").get(`${PATH}/${c.id}`);
      expect(res.body.campaign).toMatchObject({ fromName: null, fromEmail: null, replyToEmail: null, lastError: null });
    });

    // Supabase's transaction pooler never answers queries pipelined on one
    // connection. Plain Postgres does, so only the overlap itself can be tested.
    it("never has two queries in flight, on the pool or in a transaction", async () => {
      const c = await f.createCampaign({ recipients: 1 });
      const client = testSql();
      let active = 0;
      let most = 0;
      let total = 0;
      const track = (target: { unsafe: (...args: never[]) => PromiseLike<unknown> }) => {
        const unsafe = target.unsafe;
        target.unsafe = (...args) => {
          total++;
          most = Math.max(most, ++active);
          const query = unsafe(...args);
          const done = () => void active--;
          query.then(done, done);
          return query;
        };
      };

      try {
        track(client as never);
        const begin = client.begin as unknown as (fn: (tx: never) => unknown) => Promise<unknown>;
        Object.assign(client, {
          begin: (fn: (tx: never) => unknown) =>
            begin((tx) => {
              track(tx);
              return fn(tx);
            }),
        });
        const tracked = drizzle(client);
        await getCampaign(tracked, c.id);
        await tracked.transaction((tx) => getCampaign(tx, c.id));
      } finally {
        await client.end();
      }
      expect(total).toBe(6);
      expect(most).toBe(1);
    });

    it("limits the app's own client to one query at a time per connection", () => {
      expect(db.$client.options.max_pipeline).toBe(1);
    });

    it("enforces scope and answers 404 / 400 for missing or malformed ids", async () => {
      const b = await f.createCampaign({ trackId: ids.trackB });
      expect((await as("lead").get(`${PATH}/${b.id}`)).status).toBe(403);
      expect((await as("admin").get(`${PATH}/${randomUUID()}`)).status).toBe(404);
      expect((await as("admin").get(`${PATH}/not-a-uuid`)).status).toBe(400);
    });
  });

  describe("PATCH /campaigns/:id", () => {
    it("renames a DRAFT campaign", async () => {
      const id = (await create({ name: "Old", trackId: ids.trackA })).body.campaign.id;
      const res = await as("lead").patch(`${PATH}/${id}`, { name: "New" });

      expect(res.status).toBe(200);
      expect(res.body.campaign.name).toBe("New");
    });

    // Changing the template re-pins it, and dispatch requires the TESTED
    // version, so the earlier test send no longer counts.
    it("re-pins the template version and so invalidates an earlier test send", async () => {
      const c = await f.createCampaign({ recipients: 2, versionId: ids.v1 });
      await f.markTested(c.id, ids.v1);

      const res = await as("admin").patch(`${PATH}/${c.id}`, { templateId: ids.template });
      expect(res.status).toBe(200);
      expect(res.body.campaign.templateVersionId).toBe(ids.v2);

      const dispatch = await request(app).post(`${PATH}/${c.id}/dispatch`).set("authorization", f.bearer("admin"));
      expect(dispatch.status).toBe(409);
    });

    it("refuses to edit a campaign that is not DRAFT", async () => {
      const c = await f.createCampaign({ status: "SENDING" });
      const res = await as("admin").patch(`${PATH}/${c.id}`, { name: "Too late" });

      expect(res.status).toBe(409);
      expect(res.body.error.details).toMatchObject({ reason: "CAMPAIGN_NOT_DRAFT", status: "SENDING" });
    });

    it("requires scope on the destination track as well as the current one", async () => {
      const id = (await create({ name: "Move me", trackId: ids.trackA })).body.campaign.id;

      expect((await as("lead").patch(`${PATH}/${id}`, { trackId: ids.trackB })).status).toBe(403);
      expect((await as("lead").patch(`${PATH}/${id}`, { trackId: null })).status).toBe(403);

      const moved = await as("admin").patch(`${PATH}/${id}`, { trackId: ids.trackB });
      expect(moved.status).toBe(200);
      expect(moved.body.campaign.trackId).toBe(ids.trackB);
    });

    it("rejects moving to a track the pinned template does not allow", async () => {
      const own = await template({ status: "PUBLISHED", trackId: ids.trackA });
      const id = (await create({ name: "Bound", templateId: own, trackId: ids.trackA })).body.campaign.id;

      const res = await as("admin").patch(`${PATH}/${id}`, { trackId: ids.trackB });
      expect(res.status).toBe(400);
      expect(res.body.error.details).toMatchObject({ reason: "TEMPLATE_TRACK_MISMATCH" });
    });

    it("rejects an empty or unknown-field body", async () => {
      const id = (await create({ name: "X", trackId: ids.trackA })).body.campaign.id;
      expect((await as("admin").patch(`${PATH}/${id}`, {})).status).toBe(400);
      expect((await as("admin").patch(`${PATH}/${id}`, { status: "SENDING" })).status).toBe(400);
    });
  });

  describe("DELETE /campaigns/:id", () => {
    it("deletes a DRAFT campaign with its recipients", async () => {
      const c = await f.createCampaign({ recipients: 3 });

      expect((await as("admin").delete(`${PATH}/${c.id}`)).status).toBe(204);
      expect(await sql`select 1 from campaigns where id = ${c.id}`).toHaveLength(0);
      expect(await sql`select 1 from campaign_recipients where campaign_id = ${c.id}`).toHaveLength(0);
      expect((await as("admin").delete(`${PATH}/${c.id}`)).status).toBe(404);
    });

    it("refuses to delete a campaign that is not DRAFT", async () => {
      const c = await f.createCampaign({ status: "COMPLETED" });

      const res = await as("admin").delete(`${PATH}/${c.id}`);
      expect(res.status).toBe(409);
      expect(await sql`select 1 from campaigns where id = ${c.id}`).toHaveLength(1);
    });

    it("enforces track scope", async () => {
      const c = await f.createCampaign({ trackId: ids.trackB });
      expect((await as("lead").delete(`${PATH}/${c.id}`)).status).toBe(403);
    });
  });

  describe("GET /campaigns/:id/recipients", () => {
    it("lists recipients in file order, filtered by status, across pages", async () => {
      const c = await f.createCampaign({ recipients: 5 });
      await sql`update campaign_recipients set status = 'FAILED', error_code = 'PROVIDER_FAILED' where campaign_id = ${c.id} and position in (2, 4)`;

      const all = await walk(`${PATH}/${c.id}/recipients`, { limit: 2 });
      const ordered = await sql<{ id: string }[]>`select id from campaign_recipients where campaign_id = ${c.id} order by position`;
      expect(all).toEqual(ordered.map((r) => r.id));

      const failed = await as("admin").get(`${PATH}/${c.id}/recipients`, { status: "FAILED" });
      expect(failed.body.items.map((r: { position: number }) => r.position)).toEqual([2, 4]);
      expect(failed.body.items[0]).toMatchObject({ email: c.email(2), status: "FAILED", errorCode: "PROVIDER_FAILED" });
    });

    it("rejects bad cursors and enforces scope", async () => {
      const b = await f.createCampaign({ trackId: ids.trackB });
      expect((await as("lead").get(`${PATH}/${b.id}/recipients`)).status).toBe(403);
      expect((await as("admin").get(`${PATH}/${b.id}/recipients`, { cursor: encodeCursor({ p: 1 }) })).status).toBe(400);
      expect((await as("admin").get(`${PATH}/${randomUUID()}/recipients`)).status).toBe(404);
    });
  });
});

/** Every campaign a principal can list, across all pages. */
async function walkAs(who: Who): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 1000; i++) {
    const res = await as(who).get(PATH, { limit: 100, ...(cursor ? { cursor } : {}) });
    out.push(...res.body.items.map((c: { id: string }) => c.id));
    cursor = res.body.nextCursor ?? undefined;
    if (!cursor) return out;
  }
  return out;
}
