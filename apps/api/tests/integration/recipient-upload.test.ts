import { randomUUID } from "node:crypto";
import ExcelJS from "exceljs";
import type { Express, RequestHandler } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RateLimitedError } from "../../src/lib/errors.js";
import { MAX_UPLOAD_BYTES } from "../../src/services/ingestion/streaming-parser.js";
import { createControlPlaneFixtures } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";

/**
 * POST /api/v1/campaigns/:id/recipients/upload and
 * DELETE /api/v1/campaigns/:id/recipients/:recipientId against real Postgres.
 *
 * The route returns the ingestion service's audit object unchanged; the first
 * block pins that object as agreed in Contract 4 (Mary's service,
 * feat/ingestion-uploads-and-xls). Everything after it tests the route itself.
 */

const available = await databaseAvailable();
const f = createControlPlaneFixtures("upload");
const { ids } = f;
const sql = f.sql;

let app: Express;
const suppressed: string[] = [];

const uploadPath = (campaignId: string) => `/api/v1/campaigns/${campaignId}/recipients/upload`;

function upload(campaignId: string, file: Buffer | null, filename = "recipients.csv", opts: { who?: "admin" | "lead"; field?: string; to?: Express; query?: string } = {}) {
  const req = request(opts.to ?? app).post(uploadPath(campaignId) + (opts.query ?? "")).set("authorization", f.bearer(opts.who ?? "admin"));
  return file ? req.attach(opts.field ?? "file", file, filename) : req;
}

const recipientPath = (campaignId: string, recipientId: string) => `/api/v1/campaigns/${campaignId}/recipients/${recipientId}`;

const remove = (campaignId: string, recipientId: string, who: "admin" | "lead" = "admin") =>
  request(app).delete(recipientPath(campaignId, recipientId)).set("authorization", f.bearer(who));

const csv = (...lines: string[]) => Buffer.from(["email,full_name", ...lines].join("\n"), "utf8");
const addr = (label: string) => `${label}-${randomUUID().slice(0, 8)}@ecx.test`;

async function xlsx(rows: Array<[string, string]>): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Recipients");
  sheet.addRow(["email", "full_name"]);
  for (const row of rows) sheet.addRow(row);
  // useSharedStrings: false sidesteps an ExcelJS 4.4.0 streaming-reader crash
  // (workbook-reader.js reads this.model.sheets before workbook.xml is parsed)
  // that hits files listing the sheet before workbook.xml, as ExcelJS writes
  // them. That is a parser issue, reported separately; this test covers the route.
  return Buffer.from(await workbook.xlsx.writeBuffer({ useSharedStrings: false }));
}

const recipientEmails = async (campaignId: string) =>
  (await sql<{ email: string; position: number }[]>`
    select email, position from campaign_recipients where campaign_id = ${campaignId} order by position
  `);

const recipientIds = async (campaignId: string) =>
  (await sql<{ id: string }[]>`select id from campaign_recipients where campaign_id = ${campaignId} order by position`).map((r) => r.id);

const totalRecipients = async (campaignId: string) =>
  (await sql<{ n: number }[]>`select total_recipients as n from campaigns where id = ${campaignId}`)[0]!.n;

const uploadCount = async (campaignId: string) =>
  (await sql<{ n: number }[]>`select count(*)::int as n from uploads where campaign_id = ${campaignId}`)[0]!.n;

describe.skipIf(!available)("recipient upload", () => {
  beforeAll(async () => {
    await f.setup();
    ({ app } = f.harness());
  });

  afterAll(async () => {
    if (suppressed.length > 0) await sql`delete from suppression_list where email in ${sql(suppressed)}`;
    await f.teardown();
  });

  describe("audit object (Contract 4)", () => {
    it("returns the ingestion audit with mutually exclusive counts", async () => {
      const c = await f.createCampaign({ recipients: 0 });
      const [a, b, blocked] = [addr("a"), addr("b"), addr("blocked")];
      await sql`insert into suppression_list (email, reason) values (${blocked}, 'MANUAL')`;
      suppressed.push(blocked);

      const res = await upload(c.id, csv(`${a},Ada`, `${b},Bo`, "not-an-email,Bad", `${a},Ada again`, `${blocked},Blocked`));

      expect(res.status).toBe(201);
      expect(Object.keys(res.body).sort()).toEqual(
        ["uploadId", "rowsTotal", "rowsValid", "rowsInvalid", "rowsDuplicate", "rowsSuppressed", "rowIssues", "rowIssuesTruncated"].sort()
      );
      expect(res.body).toMatchObject({
        rowsTotal: 5,
        rowsValid: 2,
        rowsInvalid: 1,
        rowsDuplicate: 1,
        rowsSuppressed: 1,
        rowIssuesTruncated: false,
      });
      // DATABASE_SCHEMA s3.6: the categories do not overlap.
      const { rowsTotal, rowsValid, rowsInvalid, rowsDuplicate, rowsSuppressed } = res.body;
      expect(rowsValid + rowsInvalid + rowsDuplicate + rowsSuppressed).toBe(rowsTotal);
      expect(res.body.rowIssues.map((i: { type: string }) => i.type).sort()).toEqual(["DUPLICATE", "INVALID_EMAIL", "SUPPRESSED"]);
      expect(res.body.rowIssues[0]).toEqual(
        expect.objectContaining({ row: expect.any(Number), type: expect.any(String), rawValue: expect.any(String), detail: expect.any(String) })
      );

      expect((await recipientEmails(c.id)).map((r) => r.email)).toEqual([a, b]);
    });
  });

  describe("accepted files", () => {
    it("ingests an .xlsx file", async () => {
      const c = await f.createCampaign({ recipients: 0 });
      const [a, b] = [addr("x1"), addr("x2")];

      const res = await upload(c.id, await xlsx([[a, "Ada"], [b, "Bo"]]), "recipients.xlsx");

      expect(res.status).toBe(201);
      expect(res.body.uploadId).toEqual(expect.any(String));
      expect((await recipientEmails(c.id)).map((r) => r.email)).toEqual([a, b]);
    });

    // Positions only fix file order; a skipped duplicate may leave a gap.
    it("appends a second upload after the first and skips addresses already in the campaign", async () => {
      const c = await f.createCampaign({ recipients: 0 });
      const [a, b, d] = [addr("p1"), addr("p2"), addr("p3")];

      expect((await upload(c.id, csv(`${a},A`, `${b},B`))).status).toBe(201);
      expect((await upload(c.id, csv(`${b},B`, `${d},D`))).status).toBe(201);

      const rows = await recipientEmails(c.id);
      expect(rows.map((r) => r.email)).toEqual([a, b, d]);
      expect(rows[2]!.position).toBeGreaterThan(rows[1]!.position);
      expect(await uploadCount(c.id)).toBe(2);
    });

    it("stores only the file's base name", async () => {
      const c = await f.createCampaign({ recipients: 0 });
      expect((await upload(c.id, csv(`${addr("n")},N`), "..\\..\\secret\\list.csv")).status).toBe(201);

      const [row] = await sql<{ filename: string }[]>`select filename from uploads where campaign_id = ${c.id}`;
      expect(row!.filename).toBe("list.csv");
    });
  });

  describe("rejected files", () => {
    it("rejects a file over 4 MB with 413 and records nothing", async () => {
      const c = await f.createCampaign({ recipients: 0 });
      const big = Buffer.alloc(MAX_UPLOAD_BYTES + 1, "a");

      const res = await upload(c.id, big);

      expect(res.status).toBe(413);
      expect(await uploadCount(c.id)).toBe(0);
    });

    it("rejects unsupported formats, and files whose contents do not match the extension, with 415", async () => {
      const c = await f.createCampaign({ recipients: 0 });
      const cases: Array<[Buffer, string]> = [
        [csv(`${addr("f")},F`), "recipients.xls"],
        [csv(`${addr("f")},F`), "recipients.txt"],
        [csv(`${addr("f")},F`), "recipients.xlsx"],
        [Buffer.from([0x00, 0x01, 0x02, 0x03]), "recipients.csv"],
      ];
      for (const [file, name] of cases) {
        const res = await upload(c.id, file, name);
        expect(res.status, name).toBe(415);
        expect(res.body.error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
      }
      expect(await uploadCount(c.id)).toBe(0);
    });

    it("rejects a request with no file, an empty file, or the file in the wrong field with 400", async () => {
      const c = await f.createCampaign({ recipients: 0 });

      expect((await upload(c.id, null).send({ email: "x" })).status).toBe(400);
      expect((await upload(c.id, Buffer.alloc(0))).status).toBe(400);
      expect((await upload(c.id, csv(`${addr("w")},W`), "r.csv", { field: "upload" })).status).toBe(400);
      expect(await uploadCount(c.id)).toBe(0);
    });
  });

  describe("mode", () => {
    it("replaces the whole list with ?mode=replace", async () => {
      const c = await f.createCampaign({ recipients: 0 });
      const [a, b, d] = [addr("old1"), addr("both"), addr("new1")];
      expect((await upload(c.id, csv(`${a},A`, `${b},B`))).status).toBe(201);

      const res = await upload(c.id, csv(`${d},D`, `${b},B`), "r.csv", { query: "?mode=replace" });

      expect(res.status).toBe(201);
      // An address on both lists is a new recipient, not a duplicate of the old one.
      expect(res.body).toMatchObject({ rowsTotal: 2, rowsValid: 2, rowsDuplicate: 0 });
      expect((await recipientEmails(c.id)).map((r) => [r.email, r.position])).toEqual([[d, 1], [b, 2]]);
      expect(await totalRecipients(c.id)).toBe(2);
    });

    it("appends with an explicit ?mode=append", async () => {
      const c = await f.createCampaign({ recipients: 0 });
      const [a, b] = [addr("a1"), addr("a2")];
      expect((await upload(c.id, csv(`${a},A`))).status).toBe(201);
      expect((await upload(c.id, csv(`${b},B`), "r.csv", { query: "?mode=append" })).status).toBe(201);

      expect((await recipientEmails(c.id)).map((r) => r.email)).toEqual([a, b]);
      expect(await totalRecipients(c.id)).toBe(2);
    });

    it("rejects a replacement with no valid recipients with 400 and keeps the list", async () => {
      const c = await f.createCampaign({ recipients: 0 });
      expect((await upload(c.id, csv(`${addr("k1")},A`, `${addr("k2")},B`))).status).toBe(201);
      const before = await recipientIds(c.id);

      const res = await upload(c.id, csv("not-an-email,Bad"), "r.csv", { query: "?mode=replace" });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: "VALIDATION_FAILED", details: { reason: "REPLACE_EMPTY" } });
      expect(await recipientIds(c.id)).toEqual(before);
      expect(await totalRecipients(c.id)).toBe(2);
    });

    it("refuses to replace the list of a non-DRAFT or missing campaign", async () => {
      const c = await f.createCampaign({ recipients: 2, status: "SENDING" });
      const before = await recipientIds(c.id);
      const file = csv(`${addr("s")},S`);

      const res = await upload(c.id, file, "r.csv", { query: "?mode=replace" });

      expect(res.status).toBe(409);
      expect(res.body.error.details).toMatchObject({ reason: "CAMPAIGN_NOT_DRAFT" });
      expect(await recipientIds(c.id)).toEqual(before);
      expect((await upload(randomUUID(), file, "r.csv", { query: "?mode=replace" })).status).toBe(404);
    });

    it("rejects an unknown mode or query parameter with 400 and changes nothing", async () => {
      const c = await f.createCampaign({ recipients: 2 });
      const before = await recipientIds(c.id);

      for (const query of ["?mode=Replace", "?mode=", "?mode=replace&mode=append", "?replace=true"]) {
        expect((await upload(c.id, csv(`${addr("q")},Q`), "r.csv", { query })).status, query).toBe(400);
      }
      expect(await recipientIds(c.id)).toEqual(before);
      expect(await uploadCount(c.id)).toBe(0);
    });
  });

  describe("removing a recipient", () => {
    it("deletes that recipient only and lowers the campaign's total", async () => {
      const c = await f.createCampaign({ recipients: 0 });
      const [a, b, d] = [addr("d1"), addr("d2"), addr("d3")];
      // Through the upload, so total_recipients is set as it is in real use.
      expect((await upload(c.id, csv(`${a},A`, `${b},B`, `${d},D`))).status).toBe(201);
      const [, second] = await recipientIds(c.id);

      const res = await remove(c.id, second!, "lead");

      expect(res.status).toBe(204);
      expect(res.body).toEqual({});
      expect((await recipientEmails(c.id)).map((r) => r.email)).toEqual([a, d]);
      expect(await totalRecipients(c.id)).toBe(2);
      // Already gone: a repeat is a 404 and does not lower the total again.
      expect((await remove(c.id, second!)).status).toBe(404);
      expect(await totalRecipients(c.id)).toBe(2);
    });

    it("answers 404 for an unknown recipient, another campaign's recipient, or a missing campaign", async () => {
      const [c, other] = [await f.createCampaign({ recipients: 1 }), await f.createCampaign({ recipients: 1 })];
      const [foreign] = await recipientIds(other.id);

      for (const res of [await remove(c.id, randomUUID()), await remove(c.id, foreign!), await remove(randomUUID(), foreign!)]) {
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe("NOT_FOUND");
      }
      expect(await recipientIds(c.id)).toHaveLength(1);
      expect(await recipientIds(other.id)).toEqual([foreign]);
    });

    it("answers 409 once the campaign is no longer a DRAFT", async () => {
      const c = await f.createCampaign({ recipients: 1, status: "SENDING" });
      const [id] = await recipientIds(c.id);

      const res = await remove(c.id, id!);

      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "CAMPAIGN_NOT_DRAFT" } });
      expect(await recipientIds(c.id)).toEqual([id]);
    });

    it("enforces auth, track scope and well-formed ids", async () => {
      const other = await f.createCampaign({ recipients: 1, trackId: ids.trackB });
      const [id] = await recipientIds(other.id);

      expect((await request(app).delete(recipientPath(other.id, id!))).status).toBe(401);
      expect((await remove(other.id, id!, "lead")).status).toBe(403);
      expect((await remove("not-a-uuid", id!)).status).toBe(400);
      expect((await remove(other.id, "not-a-uuid")).status).toBe(400);
      expect(await recipientIds(other.id)).toEqual([id]);
    });
  });

  describe("access and state", () => {
    it("only accepts uploads to a DRAFT campaign", async () => {
      const c = await f.createCampaign({ recipients: 0, status: "SENDING" });

      const res = await upload(c.id, csv(`${addr("s")},S`));

      expect(res.status).toBe(409);
      expect(res.body.error.details).toMatchObject({ reason: "CAMPAIGN_NOT_DRAFT", status: "SENDING" });
      expect(await uploadCount(c.id)).toBe(0);
    });

    it("enforces auth, track scope and a well-formed campaign id", async () => {
      const other = await f.createCampaign({ recipients: 0, trackId: ids.trackB });
      const file = csv(`${addr("z")},Z`);

      expect((await request(app).post(uploadPath(other.id)).attach("file", file, "r.csv")).status).toBe(401);
      expect((await upload(other.id, file, "r.csv", { who: "lead" })).status).toBe(403);
      expect((await upload(randomUUID(), file)).status).toBe(404);
      expect((await upload("not-a-uuid", file)).status).toBe(400);
    });

    it("is behind the upload rate limiter", async () => {
      const refuse: RequestHandler = (_req, _res, next) => next(new RateLimitedError(30));
      const { app: limited } = f.harness({}, { uploadLimiter: refuse });
      const c = await f.createCampaign({ recipients: 0 });

      const res = await upload(c.id, csv(`${addr("r")},R`), "r.csv", { to: limited });

      expect(res.status).toBe(429);
      expect(res.headers["retry-after"]).toBe("30");
    });
  });
});
