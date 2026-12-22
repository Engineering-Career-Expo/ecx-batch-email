import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { vi } from "vitest";
import { createApp } from "../../src/api/app.js";
import { createRequireAuth, type AuthPrincipal } from "../../src/api/middlewares/auth.js";
import { db } from "../../src/db/index.js";
import { signAccessToken } from "../../src/lib/tokens.js";
import type {
  ChunkPublisher,
  ControlDeps,
  PublishableChunk,
  WatchdogScheduler,
} from "../../src/services/campaigns/ports.js";
import { testSql } from "./db.js";

/**
 * Shared fixtures for the /campaigns/:id/* control-plane integration tests:
 * real Postgres for state, fakes for every external service.
 *
 * Each test file calls createControlPlaneFixtures() once. Every row it creates
 * uses fresh UUIDs and is removed in teardown(), so files cannot collide.
 */

export const NOW = new Date("2026-11-25T12:00:00.000Z");

export const passThrough: RequestHandler = (_req, _res, next) => next();

export function okPublisher() {
  const calls: PublishableChunk[][] = [];
  const publisher: ChunkPublisher = {
    publishCampaignChunks: vi.fn(async (_campaignId: string, chunks: readonly PublishableChunk[]) => {
      calls.push([...chunks]);
      return chunks.map((c) => ({ chunkId: c.id, messageId: `msg_${c.id}_e${c.epoch}` }));
    }),
  };
  return { publisher, calls };
}

export interface CampaignFixture {
  recipients?: number;
  status?: string;
  trackId?: string | null;
  versionId?: string;
  /** The campaign's own sender columns; unset ones stay NULL (use the default). */
  sender?: { fromName?: string; fromEmail?: string; replyToEmail?: string };
}

export interface HarnessLimiters {
  dispatchLimiter?: RequestHandler;
  testSendLimiter?: RequestHandler;
  uploadLimiter?: RequestHandler;
}

export type ChunkRow = {
  id: string;
  chunk_index: number;
  status: string;
  epoch: number;
  qstash_message_id: string | null;
  recipient_ids: string[];
};

export function createControlPlaneFixtures(label: string) {
  const sql = testSql();
  const run = randomUUID().slice(0, 8);
  const ids = {
    trackA: randomUUID(),
    trackB: randomUUID(),
    template: randomUUID(),
    v1: randomUUID(),
    v2: randomUUID(),
  };

  const principals = {
    admin: {
      id: randomUUID(), email: `admin-${run}@ecx.test`, fullName: "Ada Admin",
      role: "ADMIN", trackIds: [], tokenVersion: 0, isActive: true,
    },
    lead: {
      id: randomUUID(), email: `lead-${run}@ecx.test`, fullName: "Lee Lead",
      role: "TRACK_LEAD", trackIds: [ids.trackA], tokenVersion: 0, isActive: true,
    },
    chair: {
      id: randomUUID(), email: `chair-${run}@ecx.test`, fullName: "Cho Chair",
      role: "CHAIRPERSON", trackIds: [], tokenVersion: 0, isActive: true,
    },
  } satisfies Record<string, AuthPrincipal>;
  type Who = keyof typeof principals;

  const tokens = {} as Record<Who, string>;
  // v1 and v2 take 1 and 2; createVersion numbers from here.
  let nextVersionNumber = 3;
  const createdCampaigns: string[] = [];
  const suppressedEmails: string[] = [];

  const loadUser = async (id: string): Promise<AuthPrincipal | null> =>
    Object.values(principals).find((p) => p.id === id) ?? null;

  async function setup(templates: { v1?: { subject: string; html: string }; v2?: { subject: string; html: string } } = {}) {
    tokens.admin = await signAccessToken({ sub: principals.admin.id, tv: 0 });
    tokens.lead = await signAccessToken({ sub: principals.lead.id, tv: 0 });
    tokens.chair = await signAccessToken({ sub: principals.chair.id, tv: 0 });

    // Real rows: test_sent_by, dispatched_by, paused_by and cancelled_by
    // reference users(id). Auth itself is still resolved by loadUser.
    for (const p of Object.values(principals)) {
      await sql`
        insert into users (id, email, full_name, role, track_ids)
        values (${p.id}, ${p.email}, ${p.fullName}, ${p.role}, ${p.trackIds as string[]}::uuid[])
      `;
    }

    // {{full_name}}, not {{recipient_name}}: since #8 the send path is
    // services/templates, which derives {{first_name}}/{{last_name}}/
    // {{full_name}} from campaign_recipients.recipient_name and supplies no
    // recipient_name variable at all.
    const v1 = templates.v1 ?? { subject: "Hi {{full_name}}", html: "<p>Hi {{full_name}}</p>" };
    const v2 = templates.v2 ?? { subject: "Hello {{full_name}}", html: "<p>Hello {{full_name}}</p>" };

    await sql`
      insert into tracks (id, name, slug, brand_primary_color) values
        (${ids.trackA}, ${`${label} A ${run}`}, ${`${label}-a-${run}`}, '#112233'),
        (${ids.trackB}, ${`${label} B ${run}`}, ${`${label}-b-${run}`}, '#445566')
    `;
    await sql`
      insert into templates (id, name, subject, mjml_content, status)
      values (${ids.template}, ${`${label} template ${run}`}, 'Hi', '<mjml></mjml>', 'PUBLISHED')
    `;
    await sql`
      insert into template_versions (id, template_id, version_number, subject, mjml_content, compiled_html) values
        (${ids.v1}, ${ids.template}, 1, ${v1.subject}, '<mjml></mjml>', ${v1.html}),
        (${ids.v2}, ${ids.template}, 2, ${v2.subject}, '<mjml></mjml>', ${v2.html})
    `;
  }

  async function teardown() {
    if (createdCampaigns.length > 0) await sql`delete from campaigns where id in ${sql(createdCampaigns)}`;
    if (suppressedEmails.length > 0) await sql`delete from suppression_list where email in ${sql(suppressedEmails)}`;
    await sql`delete from template_versions where template_id = ${ids.template}`;
    await sql`delete from templates where id = ${ids.template}`;
    await sql`delete from tracks where id in ${sql([ids.trackA, ids.trackB])}`;
    await sql`delete from users where id in ${sql(Object.values(principals).map((p) => p.id))}`;
    await sql.end({ timeout: 5 }).catch(() => undefined);
  }

  async function createCampaign(opts: CampaignFixture = {}) {
    const id = randomUUID();
    const emailPrefix = `r-${id.slice(0, 8)}-`;
    const trackId = opts.trackId === undefined ? ids.trackA : opts.trackId;
    await sql`
      insert into campaigns (id, name, template_version_id, status, track_id, from_name, from_email, reply_to_email)
      values (${id}, ${`${label} campaign ${run}`}, ${opts.versionId ?? ids.v1}, ${opts.status ?? "DRAFT"}, ${trackId},
              ${opts.sender?.fromName ?? null}, ${opts.sender?.fromEmail ?? null}, ${opts.sender?.replyToEmail ?? null})
    `;
    createdCampaigns.push(id);

    const n = opts.recipients ?? 3;
    if (n > 0) {
      await sql`
        insert into campaign_recipients (campaign_id, position, email, recipient_name, merge_data)
        select ${id}, g, ${emailPrefix} || g || '@ecx.test', 'Recipient ' || g,
               jsonb_build_object('first_name', 'First' || g, 'score', g)
        from generate_series(1, ${n}::int) as g
      `;
    }
    return { id, email: (position: number) => `${emailPrefix}${position}@ecx.test` };
  }

  /**
   * Another version of the fixture template whose variables_schema declares
   * `requiredVariables`. Removed in teardown with the template's other versions.
   */
  async function createVersion(requiredVariables: string[]) {
    const id = randomUUID();
    const schema = { variables: requiredVariables, requiredVariables };
    await sql`
      insert into template_versions (id, template_id, version_number, subject, mjml_content, compiled_html, variables_schema)
      values (${id}, ${ids.template}, ${nextVersionNumber++}, 'Hi {{full_name}}', '<mjml></mjml>',
              '<p>Hi {{full_name}}</p>', ${sql.json(schema)})
    `;
    return id;
  }

  /** Merges `data` into the merge_data of the recipients at `positions` (all of them when omitted). */
  async function setMergeData(campaignId: string, data: Record<string, unknown>, positions?: number[]) {
    await sql`
      update campaign_recipients set merge_data = merge_data || ${sql.json(data as Record<string, string>)}
      where campaign_id = ${campaignId}
        ${positions ? sql`and position in ${sql(positions)}` : sql``}
    `;
  }

  async function suppress(...emails: string[]) {
    for (const email of emails) {
      await sql`insert into suppression_list (email, reason) values (${email}, 'MANUAL')`;
      suppressedEmails.push(email);
    }
  }

  const campaignStatus = async (id: string): Promise<string | undefined> =>
    (await sql`select status from campaigns where id = ${id}`)[0]?.status;

  const chunksOf = (id: string) => sql<ChunkRow[]>`
    select id, chunk_index, status, epoch, qstash_message_id, recipient_ids
    from dispatch_chunks where campaign_id = ${id} order by chunk_index
  `;

  const recipientStatuses = async (id: string): Promise<Record<string, number>> =>
    Object.fromEntries(
      (await sql<{ status: string; n: number }[]>`
        select status, count(*)::int as n from campaign_recipients where campaign_id = ${id} group by status
      `).map((r) => [r.status, r.n])
    );

  function harness(overrides: Partial<ControlDeps> = {}, limiters: HarnessLimiters = {}) {
    const { publisher, calls } = okPublisher();
    const watchdog: WatchdogScheduler = { arm: vi.fn(async (id: string, epoch: number) => `wd_${id}_e${epoch}`) };
    const deps: ControlDeps = {
      settings: {
        allowedSenderDomains: ["ecx.com.ng"],
        dnsReleaseGatePassed: true,
        enforceReleaseGate: false,
        senderName: "ECX 7.0 Team",
        senderEmail: "noreply@ecx.com.ng",
      },
      db,
      publisher,
      canceller: { cancelMessages: vi.fn(async (messageIds: readonly string[]) => messageIds.length) },
      watchdog,
      testSender: { send: vi.fn(async () => ({ messageId: "re_test" })) },
      clock: { now: () => NOW },
      ...overrides,
    };
    const app = createApp({
      v1: {
        deps,
        requireAuth: createRequireAuth(loadUser),
        dispatchLimiter: limiters.dispatchLimiter ?? passThrough,
        testSendLimiter: limiters.testSendLimiter ?? passThrough,
        uploadLimiter: limiters.uploadLimiter ?? passThrough,
      },
    });
    return { app, deps, publisher: deps.publisher, watchdog: deps.watchdog, calls };
  }

  /** What a successful test send of `templateVersionId` leaves on the campaign row. */
  async function markTested(campaignId: string, templateVersionId = ids.v1) {
    await sql`
      update campaigns
      set test_sent_at = now(), test_sent_by = ${principals.admin.id}, test_template_version_id = ${templateVersionId}
      where id = ${campaignId}
    `;
  }

  /** Who dispatched, paused and cancelled a campaign. */
  const auditOf = async (campaignId: string) =>
    (await sql<{ dispatched_by: string | null; dispatched_at: Date | null; paused_by: string | null; cancelled_by: string | null }[]>`
      select dispatched_by, dispatched_at, paused_by, cancelled_by from campaigns where id = ${campaignId}
    `)[0];

  /** The test-send columns of a campaign. */
  const testSendOf = async (campaignId: string) =>
    (await sql<{ test_sent_at: Date | null; test_sent_by: string | null; test_template_version_id: string | null }[]>`
      select test_sent_at, test_sent_by, test_template_version_id from campaigns where id = ${campaignId}
    `)[0];

  const bearer = (who: Who) => `Bearer ${tokens[who]}`;

  return {
    sql,
    run,
    ids,
    principals,
    bearer,
    setup,
    teardown,
    createCampaign,
    createVersion,
    setMergeData,
    suppress,
    campaignStatus,
    chunksOf,
    recipientStatuses,
    harness,
    markTested,
    testSendOf,
    auditOf,
  };
}
