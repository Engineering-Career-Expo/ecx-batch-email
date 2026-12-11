import { and, eq } from "drizzle-orm";
import type { Logger } from "pino";
import { campaignRecipients } from "../../db/schema.js";
import type { UnsubscribeClaims } from "../../lib/tokens.js";
import type { Queryable } from "../campaigns/ports.js";
import { insertSuppressions } from "./suppression.js";

/**
 * Records a one-click unsubscribe (PRD v2 s9.5; DATABASE_SCHEMA s1: "a
 * recorded unsubscribe becomes a suppression_list row with reason
 * UNSUBSCRIBE"). The caller has already verified the token's signature.
 *
 *   APPLIED             a new active suppression was written
 *   ALREADY_SUPPRESSED  the address was already actively suppressed, for any
 *                       reason; nothing changed (the original reason is kept)
 *   UNMAPPED            no recipient matches both ids. Expected for test-send
 *                       links, which are signed with the tester's user id
 *                       (test-send.ts), and for campaigns since purged.
 *
 * The caller answers all three identically, so the endpoint reveals nothing
 * about which recipients exist and is safe to repeat.
 *
 * The address comes from the recipient row, never from the request: the token
 * carries ids only, which keeps personal data out of URLs and mail logs.
 *
 * Recipient status is deliberately left alone. It tracks the send pipeline and
 * only moves forward; the suppression row is what stops future mail, via the
 * upload-time check and the send-time recheck.
 */
export type UnsubscribeOutcome = "APPLIED" | "ALREADY_SUPPRESSED" | "UNMAPPED";

export async function processUnsubscribe(
  q: Queryable,
  claims: UnsubscribeClaims,
  log: Logger
): Promise<UnsubscribeOutcome> {
  // Both ids must match one row: the same binding the token enforces, so a
  // genuine token for campaign A can never act on a recipient of campaign B.
  const [recipient] = await q
    .select({ id: campaignRecipients.id, email: campaignRecipients.email })
    .from(campaignRecipients)
    .where(and(eq(campaignRecipients.id, claims.recipientId), eq(campaignRecipients.campaignId, claims.campaignId)))
    .limit(1);

  let outcome: UnsubscribeOutcome = "UNMAPPED";
  if (recipient) {
    // Idempotent by the partial unique index; a concurrent duplicate click
    // conflicts and becomes ALREADY_SUPPRESSED, never a second row.
    const inserted = await insertSuppressions(q, {
      addresses: [recipient.email],
      reason: "UNSUBSCRIBE",
      sourceCampaignId: claims.campaignId,
      sourceRecipientId: claims.recipientId,
    });
    outcome = inserted.length > 0 ? "APPLIED" : "ALREADY_SUPPRESSED";
  }

  // ids only: never the token or the address.
  log.info(
    { event: "unsubscribe.processed", campaignId: claims.campaignId, recipientId: claims.recipientId, outcome },
    "Unsubscribe processed"
  );
  return outcome;
}
