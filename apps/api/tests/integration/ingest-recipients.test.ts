import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { db } from "../../src/db/index.js";
import {
  campaignRecipients,
  campaigns,
  dispatchChunks,
  suppressionList,
  uploads,
} from "../../src/db/schema.js";
import { getCampaignTelemetryCounts } from "../../src/services/campaigns/telemetry.js";
import { ingestCampaignRecipients, removeRecipient } from "../../src/services/ingestion/ingest-recipients.js";
import { databaseAvailable, testSql } from "../helpers/db.js";

const available = await databaseAvailable();
const sql = testSql();

const CAMPAIGN_ID = "77777777-7777-4777-8777-777777777777";
const TELEMETRY_CAMPAIGN_ID = "77777777-7777-4777-8777-777777777778";
const TEMPLATE_VERSION_ID = "88888888-8888-4888-8888-888888888888";
const TEMPLATE_ID = "99999999-9999-4999-8999-999999999999";

async function cleanupCampaign(campaignId: string) {
  await sql`delete from campaign_recipients where campaign_id = ${campaignId}`;
  await sql`delete from dispatch_chunks where campaign_id = ${campaignId}`;
  await sql`delete from uploads where campaign_id = ${campaignId}`;
  await sql`delete from campaigns where id = ${campaignId}`;
}

describe.skipIf(!available)("ingestCampaignRecipients against real Postgres", () => {
  beforeAll(async () => {
    await cleanupCampaign(CAMPAIGN_ID);
    await cleanupCampaign(TELEMETRY_CAMPAIGN_ID);
    await sql`delete from suppression_list where email in ('active-suppressed@ecx.test', 'removed-suppressed@ecx.test')`;
    await sql`delete from template_versions where id = ${TEMPLATE_VERSION_ID}`;
    await sql`delete from templates where id = ${TEMPLATE_ID}`;

    await sql`
      insert into templates (id, name, subject, mjml_content, status)
      values (${TEMPLATE_ID}, 'Ingest Test Template', 'Subject', '<mjml></mjml>', 'PUBLISHED')
    `;

    await sql`
      insert into template_versions (id, template_id, version_number, subject, mjml_content, compiled_html)
      values (${TEMPLATE_VERSION_ID}, ${TEMPLATE_ID}, 1, 'Subject', '<mjml></mjml>', '<p>Hi</p>')
    `;

    await sql`
      insert into campaigns (id, name, template_version_id, status, total_recipients)
      values (${CAMPAIGN_ID}, 'Ingest Integration Campaign', ${TEMPLATE_VERSION_ID}, 'DRAFT', 0)
    `;

    await sql`
      insert into campaigns (id, name, template_version_id, status, total_recipients)
      values (${TELEMETRY_CAMPAIGN_ID}, 'Telemetry Integration Campaign', ${TEMPLATE_VERSION_ID}, 'DRAFT', 0)
    `;
  });

  afterAll(async () => {
    await cleanupCampaign(CAMPAIGN_ID);
    await cleanupCampaign(TELEMETRY_CAMPAIGN_ID);
    await sql`delete from suppression_list where email in ('active-suppressed@ecx.test', 'removed-suppressed@ecx.test')`;
    await sql`delete from template_versions where id = ${TEMPLATE_VERSION_ID}`;
    await sql`delete from templates where id = ${TEMPLATE_ID}`;
    await sql.end({ timeout: 5 }).catch(() => undefined);
  });

  it("ingests batches, increments totalRecipients, reports conflict skips, and continues position across uploads", async () => {
    const firstCsv = [
      "email,full_name",
      "first@ecx.test,First User",
      "second@ecx.test,Second User",
    ].join("\n");

    const firstResult = await ingestCampaignRecipients(
      {
        campaignId: CAMPAIGN_ID,
        filename: "batch-1.csv",
        source: Buffer.from(firstCsv, "utf8"),
      },
      db,
    );

    expect(firstResult.uploadId).toBeTruthy();
    expect(firstResult.rowsTotal).toBe(2);
    expect(firstResult.rowsValid).toBe(2);
    expect(firstResult.rowsInvalid).toBe(0);
    expect(firstResult.rowsDuplicate).toBe(0);
    expect(firstResult.rowsSuppressed).toBe(0);
    expect(firstResult.rowIssuesTruncated).toBe(false);

    const secondCsv = [
      "email,full_name",
      "second@ecx.test,Duplicate Second",
      "third@ecx.test,Third User",
    ].join("\n");

    const secondResult = await ingestCampaignRecipients(
      {
        campaignId: CAMPAIGN_ID,
        filename: "batch-2.csv",
        source: Buffer.from(secondCsv, "utf8"),
      },
      db,
    );

    expect(secondResult.uploadId).toBeTruthy();
    expect(secondResult.rowsTotal).toBe(2);
    expect(secondResult.rowsValid).toBe(1);
    expect(secondResult.rowsDuplicate).toBe(1);
    expect(secondResult.rowsInvalid).toBe(0);
    expect(secondResult.rowsSuppressed).toBe(0);
    expect(secondResult.rowIssuesTruncated).toBe(false);
    expect(secondResult.rowIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rawValue: "second@ecx.test",
          type: "DUPLICATE",
        }),
      ]),
    );

    const [campaignRow] = await db
      .select({ totalRecipients: campaigns.totalRecipients })
      .from(campaigns)
      .where(eq(campaigns.id, CAMPAIGN_ID));
    expect(campaignRow?.totalRecipients).toBe(3);

    const recipientRows = await db
      .select({
        email: campaignRecipients.email,
        position: campaignRecipients.position,
      })
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, CAMPAIGN_ID))
      .orderBy(asc(campaignRecipients.position));

    expect(recipientRows).toEqual([
      { email: "first@ecx.test", position: 1 },
      { email: "second@ecx.test", position: 2 },
      { email: "third@ecx.test", position: 4 },
    ]);
  });

  it("skips active suppression rows and allows soft-removed suppression rows", async () => {
    await db.insert(suppressionList).values([
      {
        email: "active-suppressed@ecx.test",
        reason: "MANUAL",
        removedAt: null,
      },
      {
        email: "removed-suppressed@ecx.test",
        reason: "MANUAL",
        removedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);

    const csv = [
      "email,full_name",
      "active-suppressed@ecx.test,Blocked User",
      "removed-suppressed@ecx.test,Allowed User",
    ].join("\n");

    const result = await ingestCampaignRecipients(
      {
        campaignId: CAMPAIGN_ID,
        filename: "suppression-check.csv",
        source: Buffer.from(csv, "utf8"),
      },
      db,
    );

    expect(result.rowsSuppressed).toBe(1);
    expect(result.rowsValid).toBe(1);

    const inserted = await db
      .select({ email: campaignRecipients.email })
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, CAMPAIGN_ID));

    const emails = inserted.map((r) => r.email);
    expect(emails).toContain("removed-suppressed@ecx.test");
    expect(emails).not.toContain("active-suppressed@ecx.test");
  });

  it("counts SENT, DELIVERED, BOUNCED, and COMPLAINED toward sent_count in getCampaignTelemetryCounts", async () => {
    await db.insert(campaignRecipients).values([
      {
        campaignId: TELEMETRY_CAMPAIGN_ID,
        email: "r1@ecx.test",
        recipientName: "Recipient 1",
        mergeData: {},
        status: "SENT",
        position: 1,
      },
      {
        campaignId: TELEMETRY_CAMPAIGN_ID,
        email: "r2@ecx.test",
        recipientName: "Recipient 2",
        mergeData: {},
        status: "DELIVERED",
        position: 2,
      },
      {
        campaignId: TELEMETRY_CAMPAIGN_ID,
        email: "r3@ecx.test",
        recipientName: "Recipient 3",
        mergeData: {},
        status: "BOUNCED",
        position: 3,
      },
      {
        campaignId: TELEMETRY_CAMPAIGN_ID,
        email: "r4@ecx.test",
        recipientName: "Recipient 4",
        mergeData: {},
        status: "COMPLAINED",
        position: 4,
      },
      {
        campaignId: TELEMETRY_CAMPAIGN_ID,
        email: "r5@ecx.test",
        recipientName: "Recipient 5",
        mergeData: {},
        status: "FAILED",
        position: 5,
      },
    ]);

    await db.insert(dispatchChunks).values([
      {
        campaignId: TELEMETRY_CAMPAIGN_ID,
        chunkIndex: 0,
        recipientIds: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
        idempotencyKey: `telemetry-test-chunk-0-${TELEMETRY_CAMPAIGN_ID}`,
        recipientCount: 1,
      },
    ]);

    const counts = await getCampaignTelemetryCounts(TELEMETRY_CAMPAIGN_ID, db);

    expect(counts.sent_count).toBe(4);
    expect(counts.delivered_count).toBe(1);
    expect(counts.bounced_count).toBe(1);
    expect(counts.complained_count).toBe(1);
    expect(counts.failed_count).toBe(1);
    expect(counts.total_chunks).toBe(1);
  });

  it("counts invalid vs duplicate rows separately and truncates rowIssues past 100", async () => {
    const lines = ["email,full_name"];
    for (let i = 0; i < 60; i++) {
      lines.push(`not-an-email-${i},Invalid ${i}`);
    }
    for (let i = 0; i < 45; i++) {
      lines.push(`dup-${i}@ecx.test,Dup A ${i}`);
      lines.push(`dup-${i}@ecx.test,Dup B ${i}`);
    }

    const result = await ingestCampaignRecipients(
      {
        campaignId: CAMPAIGN_ID,
        filename: "issues-truncation.csv",
        source: Buffer.from(lines.join("\n"), "utf8"),
      },
      db,
    );

    expect(result.rowsInvalid).toBe(60);
    expect(result.rowsDuplicate).toBe(45);
    expect(result.rowIssuesTruncated).toBe(true);
  });

  it("records failed upload status outside rollback without typing system errors as INVALID_EMAIL", async () => {
    const csv = ["email,full_name", "fail-check@ecx.test,Fail User"].join("\n");

    const failingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async () => {
            throw new Error("simulated tx failure");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await expect(
      ingestCampaignRecipients(
        {
          campaignId: CAMPAIGN_ID,
          filename: "failing-upload.csv",
          source: Buffer.from(csv, "utf8"),
        },
        failingDb,
      ),
    ).rejects.toThrow("simulated tx failure");

    const uploadRows = await db
      .select()
      .from(uploads)
      .where(eq(uploads.campaignId, CAMPAIGN_ID));

    const failedUpload = uploadRows.find((u) => u.filename === "failing-upload.csv");
    expect(failedUpload).toBeTruthy();
    expect(failedUpload?.status).toBe("FAILED");
    expect(failedUpload?.rowIssues).toEqual([
      expect.objectContaining({
        type: "SYSTEM_ERROR",
        detail: "simulated tx failure",
      }),
    ]);
  });

  it("replaces recipients in replace mode, resets totalRecipients, and restarts positions at 1", async () => {
    const replaceCsv = [
      "email,full_name",
      "fresh-1@ecx.test,Fresh One",
      "fresh-2@ecx.test,Fresh Two",
    ].join("\n");

    const result = await ingestCampaignRecipients(
      {
        campaignId: CAMPAIGN_ID,
        filename: "replace.csv",
        source: Buffer.from(replaceCsv, "utf8"),
        mode: "replace",
      },
      db,
    );

    expect(result.rowsValid).toBe(2);

    const [campaignRow] = await db
      .select({ totalRecipients: campaigns.totalRecipients })
      .from(campaigns)
      .where(eq(campaigns.id, CAMPAIGN_ID));
    expect(campaignRow?.totalRecipients).toBe(2);

    const rows = await db
      .select({
        email: campaignRecipients.email,
        position: campaignRecipients.position,
      })
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, CAMPAIGN_ID))
      .orderBy(asc(campaignRecipients.position));

    expect(rows).toEqual([
      { email: "fresh-1@ecx.test", position: 1 },
      { email: "fresh-2@ecx.test", position: 2 },
    ]);
  });

  it("rolls back replace mode when no valid recipients remain", async () => {
    const beforeRows = await db
      .select({ email: campaignRecipients.email })
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, CAMPAIGN_ID))
      .orderBy(asc(campaignRecipients.position));

    const badCsv = ["email,full_name", "not-an-email,Bad User"].join("\n");

    await expect(
      ingestCampaignRecipients(
        {
          campaignId: CAMPAIGN_ID,
          filename: "replace-empty.csv",
          source: Buffer.from(badCsv, "utf8"),
          mode: "replace",
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "REPLACE_EMPTY" });

    const afterRows = await db
      .select({ email: campaignRecipients.email })
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, CAMPAIGN_ID))
      .orderBy(asc(campaignRecipients.position));

    expect(afterRows).toEqual(beforeRows);
  });

  it("rejects replace mode on a non-DRAFT campaign with NOT_DRAFT and preserves recipients", async () => {
    await sql`update campaigns set status = 'SENDING' where id = ${CAMPAIGN_ID}`;

    try {
      const csv = ["email,full_name", "after-send@ecx.test,Late User"].join("\n");

      await expect(
        ingestCampaignRecipients(
          {
            campaignId: CAMPAIGN_ID,
            filename: "replace-sending.csv",
            source: Buffer.from(csv, "utf8"),
            mode: "replace",
          },
          db,
        ),
      ).rejects.toMatchObject({ code: "NOT_DRAFT" });

      const rows = await db
        .select({ email: campaignRecipients.email })
        .from(campaignRecipients)
        .where(eq(campaignRecipients.campaignId, CAMPAIGN_ID));
      expect(rows.some((r) => r.email === "after-send@ecx.test")).toBe(false);
    } finally {
      await sql`update campaigns set status = 'DRAFT' where id = ${CAMPAIGN_ID}`;
    }
  });

  it("removes a recipient on a DRAFT campaign and decrements totalRecipients", async () => {
    const [target] = await db
      .select({ id: campaignRecipients.id })
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, CAMPAIGN_ID))
      .orderBy(asc(campaignRecipients.position))
      .limit(1);

    const [beforeCampaign] = await db
      .select({ totalRecipients: campaigns.totalRecipients })
      .from(campaigns)
      .where(eq(campaigns.id, CAMPAIGN_ID));

    const res = await removeRecipient(CAMPAIGN_ID, target!.id, db);
    expect(res.deletedId).toBe(target!.id);

    const [afterCampaign] = await db
      .select({ totalRecipients: campaigns.totalRecipients })
      .from(campaigns)
      .where(eq(campaigns.id, CAMPAIGN_ID));
    expect(afterCampaign?.totalRecipients).toBe((beforeCampaign?.totalRecipients ?? 0) - 1);
  });

  it("throws NOT_FOUND when removeRecipient uses a recipient id from another campaign", async () => {
    const [otherRecipient] = await db
      .select({ id: campaignRecipients.id })
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, TELEMETRY_CAMPAIGN_ID))
      .limit(1);

    const beforeCount = (
      await db
        .select({ id: campaignRecipients.id })
        .from(campaignRecipients)
        .where(eq(campaignRecipients.campaignId, CAMPAIGN_ID))
    ).length;

    await expect(
      removeRecipient(CAMPAIGN_ID, otherRecipient!.id, db),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const afterCount = (
      await db
        .select({ id: campaignRecipients.id })
        .from(campaignRecipients)
        .where(eq(campaignRecipients.campaignId, CAMPAIGN_ID))
    ).length;
    expect(afterCount).toBe(beforeCount);
  });

  it("throws NOT_DRAFT when removeRecipient is called on a non-DRAFT campaign", async () => {
    const [target] = await db
      .select({ id: campaignRecipients.id })
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, CAMPAIGN_ID))
      .limit(1);

    await sql`update campaigns set status = 'SENDING' where id = ${CAMPAIGN_ID}`;

    try {
      await expect(
        removeRecipient(CAMPAIGN_ID, target!.id, db),
      ).rejects.toMatchObject({ code: "NOT_DRAFT" });
    } finally {
      await sql`update campaigns set status = 'DRAFT' where id = ${CAMPAIGN_ID}`;
    }
  });
});
