import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../../src/db/index.js";
import { planCampaignChunks } from "../../src/services/ingestion/chunk-planner.js";
import { freezeSendSet } from "../../src/services/ingestion/suppression-guard.js";
import { databaseAvailable, testSql } from "../helpers/db.js";

const available = await databaseAvailable();
const sql = testSql();

const CAMPAIGN_ID = "11111111-1111-4111-8111-111111111111";
const TEMPLATE_VERSION_ID = "22222222-2222-4222-8222-222222222222";
const TEMPLATE_ID = "33333333-3333-4333-8333-333333333333";
const REC_1 = "44444444-4444-4444-8444-444444444401";
const REC_2 = "44444444-4444-4444-8444-444444444402";
const REC_3 = "44444444-4444-4444-8444-444444444403";

describe.skipIf(!available)("planCampaignChunks and freezeSendSet against real Postgres", () => {
  beforeAll(async () => {
    await sql`delete from dispatch_chunks where campaign_id = ${CAMPAIGN_ID}`;
    await sql`delete from campaign_recipients where campaign_id = ${CAMPAIGN_ID}`;
    await sql`delete from campaigns where id = ${CAMPAIGN_ID}`;
    await sql`delete from template_versions where id = ${TEMPLATE_VERSION_ID}`;
    await sql`delete from templates where id = ${TEMPLATE_ID}`;
    await sql`delete from suppression_list where email = 'blocked@ecx.test'`;

    await sql`
      insert into templates (id, name, subject, mjml_content, status)
      values (${TEMPLATE_ID}, 'Ingestion Test Template', 'Subject', '<mjml></mjml>', 'PUBLISHED')
    `;

    await sql`
      insert into template_versions (id, template_id, version_number, subject, mjml_content, compiled_html)
      values (${TEMPLATE_VERSION_ID}, ${TEMPLATE_ID}, 1, 'Subject', '<mjml></mjml>', '<p>Hi</p>')
    `;

    await sql`
      insert into campaigns (id, name, template_version_id, status)
      values (${CAMPAIGN_ID}, 'Ingestion Integration Campaign', ${TEMPLATE_VERSION_ID}, 'DRAFT')
    `;

    await sql`
      insert into suppression_list (email, reason)
      values ('blocked@ecx.test', 'MANUAL')
    `;

    await sql`
      insert into campaign_recipients (id, campaign_id, position, email, recipient_name, merge_data, status)
      values
        (${REC_1}, ${CAMPAIGN_ID}, 1, 'one@ecx.test', 'One', '{}'::jsonb, 'PENDING'),
        (${REC_2}, ${CAMPAIGN_ID}, 2, 'blocked@ecx.test', 'Blocked', '{}'::jsonb, 'PENDING'),
        (${REC_3}, ${CAMPAIGN_ID}, 3, 'three@ecx.test', 'Three', '{}'::jsonb, 'PENDING')
    `;
  });

  afterAll(async () => {
    await sql`delete from dispatch_chunks where campaign_id = ${CAMPAIGN_ID}`;
    await sql`delete from campaign_recipients where campaign_id = ${CAMPAIGN_ID}`;
    await sql`delete from campaigns where id = ${CAMPAIGN_ID}`;
    await sql`delete from template_versions where id = ${TEMPLATE_VERSION_ID}`;
    await sql`delete from templates where id = ${TEMPLATE_ID}`;
    await sql`delete from suppression_list where email = 'blocked@ecx.test'`;
    await sql.end({ timeout: 5 }).catch(() => undefined);
  });

  it("plans chunks in position order, suppresses active suppressed emails, and freezes send_set idempotently", async () => {
    const plan = await planCampaignChunks(CAMPAIGN_ID, 2, db);
    expect(plan.suppressedRecipientsCount).toBe(1);
    expect(plan.plannedRecipientsCount).toBe(2);
    expect(plan.chunks).toHaveLength(1);
    expect(plan.chunks[0]?.recipientIds).toEqual([REC_1, REC_3]);

    // Second plan call should not re-plan already-chunked recipients
    const secondPlan = await planCampaignChunks(CAMPAIGN_ID, 2, db);
    expect(secondPlan.chunkCount).toBe(0);
    expect(secondPlan.plannedRecipientsCount).toBe(0);

    const chunkId = plan.chunks[0]!.id;
    const firstFreeze = await freezeSendSet(chunkId, db);
    expect(firstFreeze.eligibleRecipients.map((r) => r.id)).toEqual([REC_1, REC_3]);

    // Subsequent freeze call returns the persisted send_set
    const secondFreeze = await freezeSendSet(chunkId, db);
    expect(secondFreeze.eligibleRecipients.map((r) => r.id)).toEqual([REC_1, REC_3]);
  });
});