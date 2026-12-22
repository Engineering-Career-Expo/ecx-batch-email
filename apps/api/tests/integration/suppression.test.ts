import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Express } from "express";
import postgres from "postgres";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "../../src/config/env.js";
import type { Database } from "../../src/services/campaigns/ports.js";
import { encodeCursor } from "../../src/services/suppression/list-query.js";
import { createControlPlaneFixtures } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";

/**
 * GET / POST / DELETE /api/v1/suppression against real Postgres.
 *
 * suppression_list is global and other files run in parallel, so every address
 * here carries this run's id and every list call filters on it (q=run).
 */

const available = await databaseAvailable();
const f = createControlPlaneFixtures("suppression");
const { principals } = f;
const sql = f.sql;
const RUN = `supp${f.run}`;
const PATH = "/api/v1/suppression";

type Who = "admin" | "lead" | "chair";

let app: Express;

/** A fresh, run-scoped address. */
const address = (label: string) => `${label}-${randomUUID().slice(0, 8)}.${RUN}@ecx.test`;

const list = (query: Record<string, string | number> = {}, who: Who = "admin") =>
  request(app).get(PATH).query({ q: RUN, ...query }).set("authorization", f.bearer(who));

const add = (body: unknown, who: Who = "admin") =>
  request(app).post(PATH).set("authorization", f.bearer(who)).send(body as object);

const remove = (id: string, who: Who = "admin") =>
  request(app).delete(`${PATH}/${id}`).set("authorization", f.bearer(who));

/** Seeds a row directly, for reasons the API cannot create. */
async function seed(reason: string, opts: { email?: string; createdAt?: string; removed?: boolean } = {}) {
  const email = opts.email ?? address(reason.toLowerCase());
  const [row] = await sql<{ id: string }[]>`
    insert into suppression_list (email, reason, created_at, removed_at)
    values (${email}, ${reason}, ${opts.createdAt ?? sql`now()`}, ${opts.removed ? sql`now()` : null})
    returning id
  `;
  return { id: row!.id, email };
}

const rowById = async (id: string) =>
  (await sql<{ email: string; reason: string; removed_at: Date | null; removed_by: string | null; created_by: string | null; notes: string | null }[]>`
    select email, reason, removed_at, removed_by, created_by, notes from suppression_list where id = ${id}
  `)[0];

/** Follows nextCursor to the end and returns every id, in order. */
async function walk(query: Record<string, string | number>): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await list({ ...query, ...(cursor ? { cursor } : {}) });
    expect(res.status).toBe(200);
    ids.push(...res.body.items.map((i: { id: string }) => i.id));
    cursor = res.body.nextCursor ?? undefined;
    if (!cursor) return ids;
  }
  throw new Error("pagination did not terminate");
}

describe.skipIf(!available)("suppression API", () => {
  beforeAll(async () => {
    await f.setup();
    ({ app } = f.harness());
  });

  afterAll(async () => {
    await sql`delete from suppression_list where email like ${`%.${RUN}@ecx.test`}`;
    await f.teardown();
  });

  describe("access", () => {
    it("requires a bearer token on every route", async () => {
      expect((await request(app).get(PATH)).status).toBe(401);
      expect((await request(app).post(PATH).send({ email: address("x") })).status).toBe(401);
      expect((await request(app).delete(`${PATH}/${randomUUID()}`)).status).toBe(401);
    });

    it("lets every role read and add, and only ADMIN remove", async () => {
      expect((await list({}, "lead")).status).toBe(200);
      expect((await add({ email: address("by-lead") }, "lead")).status).toBe(201);
      expect((await add({ email: address("by-chair") }, "chair")).status).toBe(201);

      const { id } = await seed("MANUAL");
      expect((await remove(id, "lead")).status).toBe(403);
      expect((await remove(id, "chair")).status).toBe(403);
      expect((await rowById(id))!.removed_at).toBeNull();
    });
  });

  describe("POST /suppression", () => {
    it("normalises the address and records a MANUAL row attributed to the caller", async () => {
      const email = address("Mixed");
      const res = await add({ email: `  ${email.toUpperCase()}  `, note: "  asked by phone  " }, "lead");

      expect(res.status).toBe(201);
      expect(res.body.created).toBe(true);
      expect(res.body.item).toMatchObject({
        email: email.toLowerCase(),
        reason: "MANUAL",
        notes: "asked by phone",
        createdBy: { id: principals.lead.id, fullName: principals.lead.fullName },
        removedAt: null,
        removedBy: null,
      });
      expect(await rowById(res.body.item.id)).toMatchObject({ created_by: principals.lead.id, reason: "MANUAL" });
    });

    it("is idempotent: re-adding an active address returns the existing row with 200", async () => {
      const email = address("twice");
      const first = await add({ email });
      const second = await add({ email: email.toUpperCase() });

      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({ created: false, item: { id: first.body.item.id } });
      expect(await sql`select 1 from suppression_list where email = ${email}`).toHaveLength(1);
    });

    it("keeps an automatic suppression's reason when the same address is added manually", async () => {
      const bounced = await seed("HARD_BOUNCE");
      const res = await add({ email: bounced.email });

      expect(res.status).toBe(200);
      expect(res.body.item).toMatchObject({ id: bounced.id, reason: "HARD_BOUNCE" });
    });

    it("rejects an invalid address with 400 and writes nothing", async () => {
      const res = await add({ email: `not-an-address.${RUN}` });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
      expect(await sql`select 1 from suppression_list where email = ${`not-an-address.${RUN}`}`).toHaveLength(0);
    });

    // The body is strict, so a client cannot forge an automatic row's provenance.
    it("rejects unknown fields, including an attempt to set the reason", async () => {
      const email = address("forged");
      const res = await add({ email, reason: "HARD_BOUNCE" });

      expect(res.status).toBe(400);
      expect(await sql`select 1 from suppression_list where email = ${email}`).toHaveLength(0);
    });

    it("rejects a missing or oversized body field", async () => {
      expect((await add({})).status).toBe(400);
      expect((await add({ email: address("long-note"), note: "x".repeat(501) })).status).toBe(400);
    });

    it("creates exactly one active row under concurrent adds of the same address", async () => {
      // The app's own client is max: 1, which would serialise these requests.
      const pool = postgres(env.DATABASE_URL, { max: 8, onnotice: () => {} });
      try {
        const pooled = f.harness({ db: drizzle(pool) as unknown as Database });
        const email = address("race");

        const results = await Promise.all(
          Array.from({ length: 6 }, () =>
            request(pooled.app).post(PATH).set("authorization", f.bearer("admin")).send({ email })
          )
        );

        expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 201]);
        expect(new Set(results.map((r) => r.body.item.id)).size).toBe(1);
        expect(await sql`select 1 from suppression_list where email = ${email} and removed_at is null`).toHaveLength(1);
      } finally {
        await pool.end({ timeout: 5 }).catch(() => undefined);
      }
    });
  });

  describe("DELETE /suppression/:id", () => {
    it("soft-removes a MANUAL row: the row survives with who removed it and when", async () => {
      const { id } = await seed("MANUAL");
      const res = await remove(id);

      expect(res.status).toBe(200);
      expect(res.body.item).toMatchObject({ id, removedBy: { id: principals.admin.id } });
      expect(res.body.item.removedAt).not.toBeNull();
      const row = await rowById(id);
      expect(row!.removed_at).not.toBeNull();
      expect(row!.removed_by).toBe(principals.admin.id);
    });

    it("removes a HARD_BOUNCE row", async () => {
      const { id } = await seed("HARD_BOUNCE");
      expect((await remove(id)).status).toBe(200);
    });

    it("is idempotent, keeping the original removal time", async () => {
      const { id } = await seed("MANUAL");
      const first = await remove(id);
      const second = await remove(id);

      expect(second.status).toBe(200);
      expect(second.body.item.removedAt).toBe(first.body.item.removedAt);
    });

    // Lifting these would resume mail to someone who withdrew consent.
    it.each(["UNSUBSCRIBE", "COMPLAINT"])("refuses to remove a %s row with 409 and leaves it active", async (reason) => {
      const { id } = await seed(reason);
      const res = await remove(id);

      expect(res.status).toBe(409);
      expect(res.body.error.details).toMatchObject({ reason: "SUPPRESSION_NOT_REMOVABLE", suppressionReason: reason });
      expect((await rowById(id))!.removed_at).toBeNull();
    });

    it("answers 404 for an unknown id and 400 for a malformed one", async () => {
      expect((await remove(randomUUID())).status).toBe(404);
      expect((await remove("not-a-uuid")).status).toBe(400);
    });

    it("lets a removed address be suppressed again, as a new row", async () => {
      const { id, email } = await seed("MANUAL");
      await remove(id);
      const res = await add({ email });

      expect(res.status).toBe(201);
      expect(res.body.item.id).not.toBe(id);
      const rows = await sql<{ removed_at: Date | null }[]>`select removed_at from suppression_list where email = ${email}`;
      expect(rows.filter((r) => r.removed_at === null)).toHaveLength(1);
      expect(rows).toHaveLength(2);
    });
  });

  describe("GET /suppression", () => {
    it("lists active rows by default, and filters by status and reason", async () => {
      const tag = `filter${randomUUID().slice(0, 6)}`;
      const active = await seed("MANUAL", { email: address(`${tag}-a`) });
      const bounced = await seed("HARD_BOUNCE", { email: address(`${tag}-b`) });
      const removed = await seed("MANUAL", { email: address(`${tag}-c`), removed: true });

      const ids = async (query: Record<string, string>) =>
        (await list({ q: tag, ...query })).body.items.map((i: { id: string }) => i.id).sort();

      expect(await ids({})).toEqual([active.id, bounced.id].sort());
      expect(await ids({ status: "removed" })).toEqual([removed.id]);
      expect(await ids({ status: "all" })).toEqual([active.id, bounced.id, removed.id].sort());
      expect(await ids({ reason: "HARD_BOUNCE" })).toEqual([bounced.id]);
    });

    it("searches case-insensitively and treats % and _ literally", async () => {
      const tag = `like${randomUUID().slice(0, 6)}`;
      const underscore = await seed("MANUAL", { email: address(`${tag}_x`) });
      await seed("MANUAL", { email: address(`${tag}yx`) });

      const res = await list({ q: `${tag.toUpperCase()}_X` });
      expect(res.body.items.map((i: { id: string }) => i.id)).toEqual([underscore.id]);
      expect((await list({ q: `${tag}%` })).body.items).toEqual([]);
    });

    it("returns rows newest first with the expected shape", async () => {
      const tag = `shape${randomUUID().slice(0, 6)}`;
      const older = await seed("MANUAL", { email: address(`${tag}-1`), createdAt: "2026-01-01T00:00:00.000001Z" });
      const newer = await seed("COMPLAINT", { email: address(`${tag}-2`), createdAt: "2026-01-02T00:00:00.000001Z" });

      const res = await list({ q: tag });
      expect(res.body.items.map((i: { id: string }) => i.id)).toEqual([newer.id, older.id]);
      expect(res.body.items[0]).toEqual({
        id: newer.id,
        email: newer.email,
        reason: "COMPLAINT",
        bounceSubtype: null,
        notes: null,
        sourceCampaignId: null,
        createdAt: "2026-01-02T00:00:00.000Z",
        createdBy: null,
        removedAt: null,
        removedBy: null,
      });
      expect(res.body.nextCursor).toBeNull();
    });

    it("pages through every row exactly once, including rows that share a timestamp", async () => {
      const tag = `page${randomUUID().slice(0, 6)}`;
      const at = "2026-02-01T09:00:00.500000Z";
      const seeded = [
        await seed("MANUAL", { email: address(`${tag}-1`), createdAt: "2026-02-01T09:00:01.000000Z" }),
        await seed("MANUAL", { email: address(`${tag}-2`), createdAt: at }),
        await seed("MANUAL", { email: address(`${tag}-3`), createdAt: at }),
        await seed("MANUAL", { email: address(`${tag}-4`), createdAt: at }),
        await seed("MANUAL", { email: address(`${tag}-5`), createdAt: "2026-02-01T08:00:00.000000Z" }),
      ];

      const expected = (await walk({ q: tag, limit: 100 }));
      expect(expected).toHaveLength(seeded.length);
      expect(await walk({ q: tag, limit: 2 })).toEqual(expected);
      expect(await walk({ q: tag, limit: 1 })).toEqual(expected);
    });

    // Regression: a cursor that passed through a JS Date kept only
    // milliseconds. A page ending on .123700 then asked for rows older than
    // .123, silently skipping .123100 and .123400.
    it("does not skip rows created within the same millisecond", async () => {
      const tag = `micro${randomUUID().slice(0, 6)}`;
      const ms = "2026-03-01T12:00:00.123";
      const seeded = [
        await seed("MANUAL", { email: address(`${tag}-a`), createdAt: `${ms}700Z` }),
        await seed("MANUAL", { email: address(`${tag}-b`), createdAt: `${ms}400Z` }),
        await seed("MANUAL", { email: address(`${tag}-c`), createdAt: `${ms}400Z` }),
        await seed("MANUAL", { email: address(`${tag}-d`), createdAt: `${ms}100Z` }),
      ];
      const sameMicro = [seeded[1]!.id, seeded[2]!.id].sort().reverse();
      const order = [seeded[0]!.id, ...sameMicro, seeded[3]!.id];

      expect(await walk({ q: tag, limit: 1 })).toEqual(order);
      expect(await walk({ q: tag, limit: 2 })).toEqual(order);
      expect(await walk({ q: tag, limit: 3 })).toEqual(order);
    });

    it("rejects malformed cursors and out-of-range parameters with 400", async () => {
      const bad: Record<string, string | number>[] = [
        { cursor: "not-base64-json" },
        { cursor: encodeCursor({ t: "2026-03-01T12:00:00.123Z", id: randomUUID() }) },
        { cursor: encodeCursor({ t: "2026-03-01T12:00:00.123456Z", id: "nope" }) },
        { limit: 0 },
        { limit: 101 },
        { status: "deleted" },
        { reason: "SPAM" },
        { unknown: "x" },
      ];
      for (const query of bad) {
        const res = await list(query);
        expect(res.status, JSON.stringify(query)).toBe(400);
      }
    });
  });
});
