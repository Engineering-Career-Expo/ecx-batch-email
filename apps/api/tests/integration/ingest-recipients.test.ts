import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../../src/db/index.js";
import { campaignRecipients, campaigns } from "../../src/db/schema.js";
import { ingestCampaignRecipients } from "../../src/services/ingestion/ingest-recipients.js";
import { databaseAvailable, testSql } from "../helpers/db.js";

const available = await databaseAvailable();
const sql = testSql();

const CAMPAIGN_ID = "77777777-7777-4777-8777-777777777777";
const TEMPLATE_VERSION_ID = "88888888-8888-4888-8888-888888888888";
const TEMPLATE_ID = "99999999-9999-4999-8999-999999999999";

describe.skipIf(!available)("ingestCampaignRecipients against real Postgres", () => {
  beforeAll(async () => {
    await sql`delete from campaign_recipients where campaign_id = ${CAMPAIGN_ID}`;
    await sql`delete from uploads where campaign_id = ${CAMPAIGN_ID}`;
    await sql`delete from campaigns where id = ${CAMPAIGN_ID}`;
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
  });

  afterAll(async () => {
    await sql`delete from campaign_recipients where campaign_id = ${CAMPAIGN_ID}`;
    await sql`delete from uploads where campaign_id = ${CAMPAIGN_ID}`;
    await sql`delete from campaigns where id = ${CAMPAIGN_ID}`;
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
      .where(eq(campaignRecipients.campaignId, CAMPAIGN_ID));

    expect(recipientRows).toEqual([
      { email: "first@ecx.test", position: 1 },
      { email: "second@ecx.test", position: 2 },
      { email: "third@ecx.test", position: 4 },
    ]);
  });
});