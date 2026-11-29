import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Express } from "express";
import postgres from "postgres";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/api/app.js";
import { API_V1_PREFIX } from "../../src/config/constants.js";
import { env } from "../../src/config/env.js";
import { db } from "../../src/db/index.js";
import type { Database } from "../../src/services/webhooks/types.js";
import { databaseAvailable } from "../helpers/db.js";
import { svixHeaders } from "../helpers/svix.js";
import { createWebhookFixtures } from "../helpers/webhook-fixtures.js";

/**
 * POST /api/v1/webhooks/resend against real Postgres: signed requests in,
 * recipient, suppression and ledger rows out.
 */

const available = await databaseAvailable();
const f = createWebhookFixtures("webhooks");
const sql = f.sql;

const RESEND_PATH = `${API_V1_PREFIX}/webhooks/resend`;
const PROVIDER_AT = "2026-11-22T23:41:12.126Z";

/**
 * The app's own client is postgres({ max: 1 }), which would quietly serialise
 * every "concurrent" request below. The concurrency tests use a real pool.
 */
const poolClient = postgres(env.DATABASE_URL, { max: 8, onnotice: () => {} });
const pooledDb: Database = drizzle(poolClient);

const svixIds: string[] = [];
const touchedEmails: string[] = [];

let app: Express;

type Recipient = { id: string; campaignId: string; email: string };

async function campaignWith(n: number, status = "SENDING"): Promise<Recipient[]> {
  const campaign = await f.createCampaign({ recipients: n, status });
  const rows = await sql<{ id: string; email: string }[]>`
    select id, email from campaign_recipients where campaign_id = ${campaign.id} order by position
  `;
  touchedEmails.push(...rows.map((r) => r.email));
  return rows.map((r) => ({ id: r.id, email: r.email, campaignId: campaign.id }));
}

async function oneRecipient(status = "PENDING"): Promise<Recipient> {
  const [r] = await campaignWith(1);
  await setStatus(r!, status);
  return r!;
}

const setStatus = (r: Recipient, status: string) =>
  sql`update campaign_recipients set status = ${status} where id = ${r.id}`;

interface EventOptions {
  /** Tag the event for this recipient (the send-chunk contract). */
  for?: Recipient;
  tags?: Record<string, string>;
  emailId?: string;
  to?: string[];
  bounce?: { type: string; subType?: string };
  createdAt?: string;
}

function resendEvent(type: string, opts: EventOptions = {}) {
  const tags = opts.tags ?? (opts.for ? { campaign_id: opts.for.campaignId, recipient_id: opts.for.id } : undefined);
  return {
    type,
    created_at: opts.createdAt ?? PROVIDER_AT,
    data: {
      email_id: opts.emailId ?? `re_${randomUUID()}`,
      to: opts.to ?? (opts.for ? [opts.for.email] : ["nobody@ecx.test"]),
      subject: "ECX update",
      ...(tags ? { tags } : {}),
      ...(opts.bounce ? { bounce: { message: "rejected", subType: "General", ...opts.bounce } } : {}),
    },
  };
}

/** POSTs a payload exactly as Svix would: raw JSON body plus valid signature headers. */
function deliver(payload: unknown, opts: { id?: string; to?: Express } = {}) {
  const id = opts.id ?? `msg_${randomUUID()}`;
  svixIds.push(id);
  const body = JSON.stringify(payload);
  return request(opts.to ?? app)
    .post(RESEND_PATH)
    .set("content-type", "application/json")
    .set(svixHeaders(body, { id }))
    .send(body);
}

const recipientRow = async (r: Recipient) =>
  (await sql<{
    status: string;
    sent_at: Date | null;
    delivered_at: Date | null;
    bounced_at: Date | null;
    complained_at: Date | null;
    bounce_type: string | null;
    error_code: string | null;
    resend_message_id: string | null;
  }[]>`
    select status, sent_at, delivered_at, bounced_at, complained_at, bounce_type, error_code, resend_message_id
    from campaign_recipients where id = ${r.id}
  `)[0]!;

const ledgerRows = (svixId: string) =>
  sql<{
    event_type: string;
    process_result: string | null;
    campaign_id: string | null;
    recipient_id: string | null;
    resend_message_id: string | null;
    provider_event_at: Date | null;
    processed: boolean;
    error_message: string | null;
  }[]>`
    select event_type, process_result, campaign_id, recipient_id, resend_message_id, provider_event_at, processed, error_message
    from webhook_events where event_id = ${svixId}
  `;

const suppressionRows = (email: string) =>
  sql<{
    reason: string;
    bounce_subtype: string | null;
    source_campaign_id: string | null;
    source_recipient_id: string | null;
    source_event_id: string | null;
    removed_at: Date | null;
  }[]>`
    select reason, bounce_subtype, source_campaign_id, source_recipient_id, source_event_id, removed_at
    from suppression_list where email = ${email} order by created_at
  `;

const activeSuppressions = async (email: string) => (await suppressionRows(email)).filter((r) => r.removed_at === null);

const lastSvixId = () => svixIds[svixIds.length - 1]!;

describe.skipIf(!available)("Resend webhook receiver", () => {
  beforeAll(async () => {
    await f.setup();
    app = createApp();
  });

  afterAll(async () => {
    if (svixIds.length > 0) {
      await sql`delete from webhook_events where event_id in ${sql(svixIds)}`;
      await sql`delete from suppression_list where source_event_id in ${sql(svixIds)}`;
    }
    if (touchedEmails.length > 0) await sql`delete from suppression_list where email in ${sql(touchedEmails)}`;
    await poolClient.end({ timeout: 5 }).catch(() => undefined);
    await f.teardown();
  });

  // --- transitions -----------------------------------------------------------

  describe("forward-only transitions", () => {
    it("marks a sent recipient DELIVERED at the provider's time and records the event", async () => {
      const r = await oneRecipient("SENT");
      const event = resendEvent("email.delivered", { for: r });

      const res = await deliver(event);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ received: true, result: "APPLIED" });
      const row = await recipientRow(r);
      expect(row.status).toBe("DELIVERED");
      expect(row.delivered_at?.toISOString()).toBe(PROVIDER_AT);

      const [ledger] = await ledgerRows(lastSvixId());
      expect(ledger).toMatchObject({
        event_type: "email.delivered",
        process_result: "APPLIED",
        campaign_id: r.campaignId,
        recipient_id: r.id,
        resend_message_id: event.data.email_id,
        processed: true,
        error_message: null,
      });
      expect(ledger!.provider_event_at?.toISOString()).toBe(PROVIDER_AT);
    });

    it("ignores a late email.sent once the recipient is DELIVERED", async () => {
      const r = await oneRecipient("SENT");
      await deliver(resendEvent("email.delivered", { for: r }));

      const res = await deliver(resendEvent("email.sent", { for: r }));

      expect(res.body.result).toBe("IGNORED_STALE");
      expect((await recipientRow(r)).status).toBe("DELIVERED");
    });

    it("never moves a BOUNCED recipient, even on a later delivery report", async () => {
      const r = await oneRecipient("SENT");
      await deliver(resendEvent("email.bounced", { for: r, bounce: { type: "Permanent" } }));

      const res = await deliver(resendEvent("email.delivered", { for: r }));

      expect(res.body.result).toBe("IGNORED_STALE");
      expect((await recipientRow(r)).status).toBe("BOUNCED");
    });

    // The send-chunk commit can land after Resend has already delivered.
    it("applies a delivery that arrives before the chunk commit, recording the message ID", async () => {
      const r = await oneRecipient("PENDING");
      const event = resendEvent("email.delivered", { for: r });

      await deliver(event);

      const row = await recipientRow(r);
      expect(row.status).toBe("DELIVERED");
      expect(row.resend_message_id).toBe(event.data.email_id);
    });

    it("lets provider evidence override a recipient the service cancelled", async () => {
      const r = await oneRecipient("CANCELLED");

      const res = await deliver(resendEvent("email.delivered", { for: r }));

      expect(res.body.result).toBe("APPLIED");
      expect((await recipientRow(r)).status).toBe("DELIVERED");
    });

    it("marks a provider failure FAILED with its own code, but never over a delivery", async () => {
      const sent = await oneRecipient("SENT");
      const delivered = await oneRecipient("DELIVERED");

      expect((await deliver(resendEvent("email.failed", { for: sent }))).body.result).toBe("APPLIED");
      expect((await deliver(resendEvent("email.failed", { for: delivered }))).body.result).toBe("IGNORED_STALE");

      expect(await recipientRow(sent)).toMatchObject({ status: "FAILED", error_code: "PROVIDER_FAILED" });
      expect((await recipientRow(delivered)).status).toBe("DELIVERED");
    });

    it("leaves recipients alone for events it does not act on", async () => {
      const r = await oneRecipient("DELIVERED");

      for (const type of ["email.opened", "email.clicked", "email.delivery_delayed"]) {
        const res = await deliver(resendEvent(type, { for: r }));
        expect(res.status, type).toBe(200);
        expect(res.body.result, type).toBe("IGNORED");
        expect((await ledgerRows(lastSvixId()))[0]?.process_result, type).toBe("IGNORED");
      }
      expect((await recipientRow(r)).status).toBe("DELIVERED");
    });
  });

  // --- suppression -----------------------------------------------------------

  describe("auto-suppression", () => {
    it("suppresses a Permanent bounce with full provenance", async () => {
      const r = await oneRecipient("SENT");

      const res = await deliver(resendEvent("email.bounced", { for: r, bounce: { type: "Permanent", subType: "General" } }));

      expect(res.body.result).toBe("APPLIED");
      const row = await recipientRow(r);
      expect(row).toMatchObject({ status: "BOUNCED", bounce_type: "Permanent" });
      expect(row.bounced_at?.toISOString()).toBe(PROVIDER_AT);
      expect(await activeSuppressions(r.email)).toEqual([
        {
          reason: "HARD_BOUNCE",
          bounce_subtype: "General",
          source_campaign_id: r.campaignId,
          source_recipient_id: r.id,
          source_event_id: lastSvixId(),
          removed_at: null,
        },
      ]);
    });

    it("records a Transient bounce without suppressing the address", async () => {
      const r = await oneRecipient("SENT");

      await deliver(resendEvent("email.bounced", { for: r, bounce: { type: "Transient" } }));

      expect(await recipientRow(r)).toMatchObject({ status: "BOUNCED", bounce_type: "Transient" });
      expect(await suppressionRows(r.email)).toEqual([]);
    });

    it("moves a delivered recipient to COMPLAINED and suppresses the address", async () => {
      const r = await oneRecipient("SENT");
      await deliver(resendEvent("email.delivered", { for: r }));

      await deliver(resendEvent("email.complained", { for: r }));

      const row = await recipientRow(r);
      expect(row.status).toBe("COMPLAINED");
      expect(row.delivered_at).not.toBeNull();
      expect((await activeSuppressions(r.email)).map((s) => s.reason)).toEqual(["COMPLAINT"]);
    });

    it("treats Resend's own suppression as a hard bounce", async () => {
      const r = await oneRecipient("SENT");

      await deliver(resendEvent("email.suppressed", { for: r }));

      expect(await recipientRow(r)).toMatchObject({ status: "BOUNCED", bounce_type: "Suppressed" });
      expect((await activeSuppressions(r.email)).map((s) => s.reason)).toEqual(["HARD_BOUNCE"]);
    });

    // Suppression follows the event, not the transition.
    it("still honours a complaint that arrives after a soft bounce made it stale", async () => {
      const r = await oneRecipient("SENT");
      await deliver(resendEvent("email.bounced", { for: r, bounce: { type: "Transient" } }));

      const res = await deliver(resendEvent("email.complained", { for: r }));

      expect(res.body.result).toBe("APPLIED");
      expect((await recipientRow(r)).status).toBe("BOUNCED");
      expect((await activeSuppressions(r.email)).map((s) => s.reason)).toEqual(["COMPLAINT"]);
    });

    it("is a no-op for an address that is already actively suppressed", async () => {
      const r = await oneRecipient("SENT");
      await sql`insert into suppression_list (email, reason) values (${r.email}, 'MANUAL')`;

      const res = await deliver(resendEvent("email.bounced", { for: r, bounce: { type: "Permanent" } }));

      expect(res.status).toBe(200);
      expect((await activeSuppressions(r.email)).map((s) => s.reason)).toEqual(["MANUAL"]);

      // A second hard bounce changes nothing at all.
      expect((await deliver(resendEvent("email.bounced", { for: r, bounce: { type: "Permanent" } }))).body.result).toBe(
        "IGNORED_STALE"
      );
    });

    it("suppresses again an address whose earlier suppression was lifted", async () => {
      const r = await oneRecipient("SENT");
      await sql`insert into suppression_list (email, reason, removed_at) values (${r.email}, 'MANUAL', now())`;

      await deliver(resendEvent("email.bounced", { for: r, bounce: { type: "Permanent" } }));

      const rows = await suppressionRows(r.email);
      expect(rows).toHaveLength(2);
      expect((await activeSuppressions(r.email)).map((s) => s.reason)).toEqual(["HARD_BOUNCE"]);
    });

    it("suppresses the normalised address of an unmapped hard bounce", async () => {
      const address = `Orphan-${randomUUID().slice(0, 8)}@ECX.test`;
      touchedEmails.push(address.toLowerCase());

      const res = await deliver(
        resendEvent("email.bounced", { to: [` ${address} `], bounce: { type: "Permanent" } })
      );

      expect(res.body.result).toBe("UNMAPPED");
      expect((await activeSuppressions(address.toLowerCase())).map((s) => s.reason)).toEqual(["HARD_BOUNCE"]);
    });

    // The payload does not say which of several addresses bounced.
    it("does not guess which address bounced on an unmapped multi-recipient message", async () => {
      const addresses = [1, 2].map((n) => `multi-${n}-${randomUUID().slice(0, 8)}@ecx.test`);
      touchedEmails.push(...addresses);

      const res = await deliver(resendEvent("email.bounced", { to: addresses, bounce: { type: "Permanent" } }));

      expect(res.body.result).toBe("UNMAPPED");
      for (const address of addresses) expect(await suppressionRows(address)).toEqual([]);
    });
  });

  // --- mapping ---------------------------------------------------------------

  describe("recipient mapping", () => {
    it("falls back to the Resend message ID when the event carries no tags", async () => {
      const r = await oneRecipient("SENT");
      const emailId = `re_${randomUUID()}`;
      await sql`update campaign_recipients set resend_message_id = ${emailId} where id = ${r.id}`;

      const res = await deliver(resendEvent("email.delivered", { emailId, to: [r.email] }));

      expect(res.body.result).toBe("APPLIED");
      expect((await recipientRow(r)).status).toBe("DELIVERED");
      expect((await ledgerRows(lastSvixId()))[0]?.recipient_id).toBe(r.id);
    });

    it("never touches a recipient whose tags name a different campaign", async () => {
      const victim = await oneRecipient("SENT");
      const other = await oneRecipient("SENT");
      const emailId = `re_${randomUUID()}`;
      await sql`update campaign_recipients set resend_message_id = ${emailId} where id = ${victim.id}`;

      // Even with an email_id that WOULD match: the tag pair is authoritative.
      const res = await deliver(
        resendEvent("email.bounced", {
          emailId,
          tags: { campaign_id: other.campaignId, recipient_id: victim.id },
          to: [victim.email],
          bounce: { type: "Transient" },
        })
      );

      expect(res.body.result).toBe("UNMAPPED");
      expect((await recipientRow(victim)).status).toBe("SENT");
    });

    // A non-UUID would otherwise reach a uuid column: 22P02, 500, endless redelivery.
    it("acknowledges an event whose tags are not UUIDs, and falls back to the message ID", async () => {
      const r = await oneRecipient("SENT");
      const emailId = `re_${randomUUID()}`;
      await sql`update campaign_recipients set resend_message_id = ${emailId} where id = ${r.id}`;

      const unmatched = await deliver(
        resendEvent("email.delivered", { tags: { campaign_id: "x", recipient_id: "'; drop table users; --" } })
      );
      const matched = await deliver(
        resendEvent("email.delivered", { emailId, tags: { campaign_id: "x", recipient_id: "y" } })
      );

      expect([unmatched.status, unmatched.body.result]).toEqual([200, "UNMAPPED"]);
      expect([matched.status, matched.body.result]).toEqual([200, "APPLIED"]);
      expect((await recipientRow(r)).status).toBe("DELIVERED");
    });

    it("ignores test sends, which have no recipient and must not suppress the operator", async () => {
      const r = await oneRecipient("SENT");
      const operator = `operator-${randomUUID().slice(0, 8)}@ecx.test`;
      touchedEmails.push(operator);

      const res = await deliver(
        resendEvent("email.complained", { tags: { campaign_id: r.campaignId, test: "true" }, to: [operator] })
      );

      expect(res.body.result).toBe("IGNORED");
      expect(await suppressionRows(operator)).toEqual([]);
    });
  });

  // --- idempotency and failure -------------------------------------------------

  describe("idempotency", () => {
    it("acknowledges a redelivered svix-id without applying it twice", async () => {
      const r = await oneRecipient("SENT");
      const id = `msg_${randomUUID()}`;
      const event = resendEvent("email.bounced", { for: r, bounce: { type: "Permanent" } });

      const first = await deliver(event, { id });
      const second = await deliver(event, { id });

      expect(first.body.result).toBe("APPLIED");
      expect(second.status).toBe(200);
      expect(second.body.result).toBe("DUPLICATE");
      expect(await ledgerRows(id)).toHaveLength(1);
      expect(await activeSuppressions(r.email)).toHaveLength(1);
    });

    it("applies exactly one of two concurrent copies of the same event", async () => {
      const r = await oneRecipient("SENT");
      const id = `msg_${randomUUID()}`;
      const event = resendEvent("email.delivered", { for: r });
      const pooled = createApp({ webhooks: { db: pooledDb } });

      const results = await Promise.all([deliver(event, { id, to: pooled }), deliver(event, { id, to: pooled })]);

      expect(results.map((res) => res.body.result).sort()).toEqual(["APPLIED", "DUPLICATE"]);
      expect(await ledgerRows(id)).toHaveLength(1);
    });

    it("acknowledges and records a signed payload it cannot use", async () => {
      const junk = await deliver({ hello: "world" });
      const nothing = await deliver(null);

      for (const res of [junk, nothing]) {
        expect(res.status).toBe(200);
        expect(res.body.result).toBe("ERROR");
      }
      const [row] = await ledgerRows(svixIds[svixIds.length - 2]!);
      expect(row).toMatchObject({ event_type: "unknown", process_result: "ERROR", processed: true });
      expect(row!.error_message).toMatch(/type/);
    });

    // The reason ledger, transition and suppression share one transaction: a
    // failure must not leave a ledger row that makes the redelivery a no-op.
    it("rolls the ledger back on a database failure so the redelivery is processed", async () => {
      const r = await oneRecipient("SENT");
      const id = `msg_${randomUUID()}`;
      const event = resendEvent("email.bounced", { for: r, bounce: { type: "Permanent" } });
      const broken = createApp({ webhooks: { db: failOnFirstUpdate(db) } });

      const failed = await deliver(event, { id, to: broken });

      expect(failed.status).toBe(500);
      expect(await ledgerRows(id)).toHaveLength(0);
      expect((await recipientRow(r)).status).toBe("SENT");
      expect(await suppressionRows(r.email)).toEqual([]);

      const redelivered = await deliver(event, { id });

      expect(redelivered.body.result).toBe("APPLIED");
      expect((await recipientRow(r)).status).toBe("BOUNCED");
      expect(await activeSuppressions(r.email)).toHaveLength(1);
    });
  });

  // --- concurrency --------------------------------------------------------------

  describe("concurrency", () => {
    it("ends BOUNCED with one suppression whichever of delivered/bounced commits first", async () => {
      const recipients = await campaignWith(20);
      await sql`update campaign_recipients set status = 'SENT' where id in ${sql(recipients.map((r) => r.id))}`;
      const pooled = createApp({ webhooks: { db: pooledDb } });

      const responses = await Promise.all(
        recipients.flatMap((r) => [
          deliver(resendEvent("email.delivered", { for: r }), { to: pooled }),
          deliver(resendEvent("email.bounced", { for: r, bounce: { type: "Permanent" } }), { to: pooled }),
        ])
      );

      expect(responses.every((res) => res.status === 200)).toBe(true);
      for (const r of recipients) {
        expect((await recipientRow(r)).status).toBe("BOUNCED");
        expect(await activeSuppressions(r.email)).toHaveLength(1);
      }
    });

    // Cancel locks the campaign row and then updates recipients. The receiver
    // locks only a recipient row and never the campaign row, so the two cannot
    // deadlock, and delivery evidence wins in either order.
    //
    // The Cancel endpoint is not on this branch's base, so this runs Cancel's
    // transaction directly, in the same lock order as cancelCampaign().
    it("races Cancel without deadlocking, and delivery evidence wins", async () => {
      const recipients = await campaignWith(20, "SENDING");
      const campaignId = recipients[0]!.campaignId;
      const pooled = createApp({ webhooks: { db: pooledDb } });

      const cancel = poolClient.begin(async (tx) => {
        await tx`select status from campaigns where id = ${campaignId} for update`;
        await tx`update campaigns set status = 'CANCELLED', updated_at = now() where id = ${campaignId}`;
        await tx`
          update campaign_recipients set status = 'CANCELLED'
          where campaign_id = ${campaignId} and status = 'PENDING'
        `;
      });

      const [, ...webhooks] = await Promise.all([
        cancel,
        ...recipients.map((r) => deliver(resendEvent("email.delivered", { for: r }), { to: pooled })),
      ]);

      expect(webhooks.every((res) => res.status === 200)).toBe(true);
      expect(await f.campaignStatus(campaignId)).toBe("CANCELLED");
      expect(await f.recipientStatuses(campaignId)).toEqual({ DELIVERED: 20 });
    });
  });
});

/**
 * A database whose transactions fail on their first UPDATE: in the receiver,
 * the recipient transition, which runs after the ledger row is inserted.
 */
function failOnFirstUpdate(real: Database): Database {
  const bind = <T extends object>(target: T, prop: string | symbol) => {
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  };

  return new Proxy(real, {
    get(target, prop) {
      if (prop !== "transaction") return bind(target, prop);
      return (run: (tx: unknown) => Promise<unknown>, config?: unknown) =>
        target.transaction(
          (tx) =>
            run(
              new Proxy(tx, {
                get(txTarget, txProp) {
                  if (txProp === "update") {
                    return () => {
                      throw new Error("injected failure: connection lost");
                    };
                  }
                  return bind(txTarget, txProp);
                },
              })
            ) as Promise<never>,
          config as never
        );
    },
  });
}
