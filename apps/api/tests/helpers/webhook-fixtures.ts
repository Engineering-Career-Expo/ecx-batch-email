import { randomUUID } from "node:crypto";
import { testSql } from "./db.js";

/**
 * Minimal Postgres fixtures for the webhook receiver tests: one template
 * version, and campaigns with recipients. Every row uses fresh UUIDs and is
 * removed in teardown(), so test files cannot collide.
 */
export function createWebhookFixtures(label: string) {
  const sql = testSql();
  const run = randomUUID().slice(0, 8);
  const templateId = randomUUID();
  const versionId = randomUUID();
  const createdCampaigns: string[] = [];

  async function setup() {
    await sql`
      insert into templates (id, name, subject, mjml_content, status)
      values (${templateId}, ${`${label} template ${run}`}, 'Hi', '<mjml></mjml>', 'PUBLISHED')
    `;
    await sql`
      insert into template_versions (id, template_id, version_number, subject, mjml_content, compiled_html)
      values (${versionId}, ${templateId}, 1, 'Hi', '<mjml></mjml>', '<p>Hi</p>')
    `;
  }

  async function teardown() {
    if (createdCampaigns.length > 0) await sql`delete from campaigns where id in ${sql(createdCampaigns)}`;
    await sql`delete from template_versions where template_id = ${templateId}`;
    await sql`delete from templates where id = ${templateId}`;
    await sql.end({ timeout: 5 }).catch(() => undefined);
  }

  /** A campaign with `recipients` PENDING recipients at positions 1..n. */
  async function createCampaign(opts: { recipients?: number; status?: string } = {}) {
    const id = randomUUID();
    const emailPrefix = `r-${id.slice(0, 8)}-`;
    await sql`
      insert into campaigns (id, name, template_version_id, status)
      values (${id}, ${`${label} campaign ${run}`}, ${versionId}, ${opts.status ?? "DRAFT"})
    `;
    createdCampaigns.push(id);

    const n = opts.recipients ?? 3;
    if (n > 0) {
      await sql`
        insert into campaign_recipients (campaign_id, position, email, recipient_name, merge_data)
        select ${id}, g, ${emailPrefix} || g || '@ecx.test', 'Recipient ' || g, '{}'::jsonb
        from generate_series(1, ${n}::int) as g
      `;
    }
    return { id };
  }

  const campaignStatus = async (id: string): Promise<string | undefined> =>
    (await sql<{ status: string }[]>`select status from campaigns where id = ${id}`)[0]?.status;

  const recipientStatuses = async (id: string): Promise<Record<string, number>> =>
    Object.fromEntries(
      (await sql<{ status: string; n: number }[]>`
        select status, count(*)::int as n from campaign_recipients where campaign_id = ${id} group by status
      `).map((r) => [r.status, r.n])
    );

  return { sql, setup, teardown, createCampaign, campaignStatus, recipientStatuses };
}
