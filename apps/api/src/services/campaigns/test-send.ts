import { createHash } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { env } from "../../config/env.js";
import { campaignRecipients, campaigns, templateVersions, tracks } from "../../db/schema.js";
import { ConflictError, NotFoundError, PublicError } from "../../lib/errors.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import { formatSender, resolveSender } from "../email/sender.js";
import { renderChunk } from "../templates/index.js";
import type { BrandContext, TemplateVersion } from "../templates/types.js";
import { createUnsubscribeUrlBuilder } from "../templates/unsubscribe.js";
import { TemplateRenderError, TestEmailProviderError, type ControlDeps, type RenderedEmail } from "./ports.js";

/**
 * POST /api/v1/campaigns/:id/test-send (PRD v2 s6.3; DISPATCH_FLOW s2 phase 1).
 *
 * Renders the campaign's current template version with a sample recipient's
 * merge data, sends ONE email to the caller's own inbox, and records the test
 * send for that exact version (campaigns.test_sent_at / test_sent_by /
 * test_template_version_id), which is what unlocks dispatch.
 *
 * There is deliberately no recipient parameter: the address is always the
 * authenticated user's, so this endpoint cannot be used to mail arbitrary
 * addresses from the organisation's domain.
 */

export const TEST_SUBJECT_PREFIX = "[TEST] ";

export interface TestSendResult {
  campaignId: string;
  messageId: string;
  sentTo: string;
  testedTemplateVersionId: string;
  /** Whether a sample recipient's merge data was used (false: the campaign has no pending recipients yet). */
  usedSampleRecipient: boolean;
  sentAt: string;
}

/** Moved to services/email/sender.ts, the one place that resolves a campaign's sender. */
export { formatSender };

export interface TestSendKeyParts {
  campaignId: string;
  /** The version being rendered: a test of a revised template is a new email, never a replay. */
  templateVersionId: string;
  userId: string;
  requestId: string;
}

/**
 * One key per (template version, user, request), within Resend's 256-character
 * limit. Hashed because the request id may come from the client's x-request-id
 * header: a client retrying with the same id gets Resend's replay instead of a
 * second email, and no header value can produce an oversized or malformed key.
 * The parts are hashed as a JSON array, so no value can shift a field boundary.
 */
export function testSendIdempotencyKey({ campaignId, templateVersionId, userId, requestId }: TestSendKeyParts): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([templateVersionId, userId, requestId]))
    .digest("hex")
    .slice(0, 32);
  return `ecx/${campaignId}/test-${digest}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface TestRenderInput {
  version: TemplateVersion;
  campaignId: string;
  /** RFC 5322 sender, the same one the provider call uses. */
  from: string;
  /** The tester's own signed unsubscribe URL; see sendTestEmail. */
  unsubscribeUrl: string;
  /** The campaign's track branding, so the copy looks like the real thing. */
  brand?: BrandContext;
  /** The sampled recipient, or blanks when the campaign has none yet. */
  recipient: { email: string; fullName?: string | null };
  /** The sampled recipient's spreadsheet columns. */
  sampleData?: Record<string, unknown>;
}

/** No campaign_recipients row is involved; this id only feeds the tag. */
const TEST_RECIPIENT_ID = "test-send";

/**
 * Renders the test email through services/templates (Contract 2), using
 * renderChunk — the exact path the real send takes. The catalog helpers
 * ({{default}}, {{formatDate}}, ...) are registered there, so anything that
 * renders here renders for recipients too; the stand-in renderer this replaced
 * had no helpers at all, and every catalog template threw "Missing helper".
 *
 * Not renderPreview, which backs the dashboard's preview frame: that one
 * hardcodes an inert "#" unsubscribe link. A test email carries a REAL signed
 * link, harmless because it is bound to the tester's user id, which matches no
 * campaign_recipients row (PRD v2 s9.5 wants unsubscribe verifiable).
 *
 * The track's branding is passed through, so the copy carries the real colour,
 * logo and {{track_name}} rather than the ECX defaults a tester would otherwise
 * have to imagine.
 *
 * Variable names come from the templates module, not from this service:
 * {{first_name}}, {{last_name}} and {{full_name}} are derived from the
 * recipient's name, and system variables are applied last, so a spreadsheet
 * column cannot override the unsubscribe link, the email or the branding.
 *
 * Exported so the mapping and the error contract are testable without a
 * database: a render failure must reach the route as TemplateRenderError (422),
 * never as an unhandled Handlebars throw (500).
 */
export function renderTestEmail({
  version,
  campaignId,
  from,
  unsubscribeUrl,
  brand,
  recipient,
  sampleData,
}: TestRenderInput): RenderedEmail {
  let rendered: RenderedEmail;
  try {
    const [item] = renderChunk(
      version,
      [
        {
          id: TEST_RECIPIENT_ID,
          email: recipient.email,
          fullName: recipient.fullName ?? null,
          mergeData: sampleData,
        },
      ],
      { campaignId, from, brand, unsubscribeUrl: () => unsubscribeUrl }
    );
    rendered = { subject: item!.subject, html: item!.html, text: item!.text };
  } catch (err) {
    // A malformed stored template arrives as a Handlebars throw. The route owes
    // the caller a 422 on a content problem, not a 500. Which half failed is
    // not recoverable from here, so `part` is left unset.
    throw new TemplateRenderError(`The template could not be rendered: ${errorMessage(err)}`, undefined, {
      cause: err,
    });
  }

  // A header cannot be empty, and an empty subject in an inbox reads as broken.
  if (rendered.subject.trim() === "") {
    throw new TemplateRenderError("The subject renders to an empty string", "subject");
  }

  return rendered;
}

export async function sendTestEmail(
  campaignId: string,
  user: AuthenticatedUser,
  requestId: string,
  deps: ControlDeps,
  log: Logger
): Promise<TestSendResult> {
  const { db } = deps;

  const [campaign] = await db
    .select({
      status: campaigns.status,
      templateVersionId: campaigns.templateVersionId,
      subject: templateVersions.subject,
      compiledHtml: templateVersions.compiledHtml,
      fromName: campaigns.fromName,
      fromEmail: campaigns.fromEmail,
      replyToEmail: campaigns.replyToEmail,
      // Left join: campaigns.track_id is nullable, and an untracked campaign
      // renders with the same ECX defaults the real send would use.
      trackName: tracks.name,
      brandPrimaryColor: tracks.brandPrimaryColor,
      logoUrl: tracks.logoUrl,
      trackReplyTo: tracks.defaultReplyTo,
    })
    .from(campaigns)
    .innerJoin(templateVersions, eq(templateVersions.id, campaigns.templateVersionId))
    .leftJoin(tracks, eq(tracks.id, campaigns.trackId))
    .where(eq(campaigns.id, campaignId))
    .limit(1);

  if (!campaign) throw new NotFoundError("Campaign not found");
  if (campaign.status !== "DRAFT") {
    // The test send exists to unlock dispatch; after dispatch it would
    // describe a version that can no longer change.
    throw new ConflictError(`A ${campaign.status} campaign cannot be test-sent.`, {
      reason: "INVALID_STATUS",
      status: campaign.status,
    });
  }

  // Sample data: the first pending recipient in file order, the one the real
  // send starts with. None yet is fine; missing variables render empty.
  const [sample] = await db
    .select({
      recipientName: campaignRecipients.recipientName,
      email: campaignRecipients.email,
      mergeData: campaignRecipients.mergeData,
    })
    .from(campaignRecipients)
    .where(and(eq(campaignRecipients.campaignId, campaignId), eq(campaignRecipients.status, "PENDING")))
    .orderBy(asc(campaignRecipients.position))
    .limit(1);

  // The unsubscribe link must work like a real one but must not act on a real
  // recipient: clicking it in a test email would otherwise suppress that
  // person. It is signed for this campaign with the tester's user id, which
  // never matches a campaign_recipients row.
  // The same builder the real send uses (services/templates/unsubscribe.ts), so
  // the two cannot drift: one endpoint, one token shape, one encoding.
  const unsubscribe = createUnsubscribeUrlBuilder(campaignId, env.APP_BASE_URL)({ id: user.id, email: user.email });

  // Resolved as send-chunk does, so the tester sees the From and Reply-To
  // recipients will get.
  const { from, replyTo } = resolveSender(campaign, campaign.trackReplyTo, {
    name: deps.settings.senderName,
    email: deps.settings.senderEmail,
  });

  let rendered;
  try {
    rendered = renderTestEmail({
      version: {
        id: campaign.templateVersionId,
        subject: campaign.subject,
        compiledHtml: campaign.compiledHtml,
      },
      campaignId,
      from,
      unsubscribeUrl: unsubscribe,
      brand: {
        trackName: campaign.trackName,
        primaryColor: campaign.brandPrimaryColor,
        logoUrl: campaign.logoUrl,
      },
      // No recipients uploaded yet: every recipient-derived variable renders
      // empty, which is the honest preview of "there is no data to show".
      recipient: sample ? { email: sample.email, fullName: sample.recipientName } : { email: "", fullName: null },
      sampleData: asRecord(sample?.mergeData),
    });
  } catch (err) {
    if (err instanceof TemplateRenderError) {
      throw new PublicError({
        status: 422,
        code: "VALIDATION_FAILED",
        message: err.message,
        details: { reason: "TEMPLATE_RENDER_FAILED", part: err.part },
        cause: err,
      });
    }
    throw err;
  }

  let messageId: string;
  try {
    ({ messageId } = await deps.testSender.send({
      from,
      ...(replyTo ? { replyTo } : {}),
      to: user.email,
      subject: `${TEST_SUBJECT_PREFIX}${rendered.subject}`,
      html: rendered.html,
      text: rendered.text,
      headers: {
        "List-Unsubscribe": `<${unsubscribe}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
      // test=true lets webhook processing tell this apart from campaign mail;
      // no recipient_id, since no campaign recipient received it.
      tags: [
        { name: "campaign_id", value: campaignId },
        { name: "test", value: "true" },
      ],
      idempotencyKey: testSendIdempotencyKey({
        campaignId,
        templateVersionId: campaign.templateVersionId,
        userId: user.id,
        requestId,
      }),
    }));
  } catch (err) {
    if (!(err instanceof TestEmailProviderError)) throw err;
    log.warn({ err, providerStatus: err.providerStatus }, "Test send refused or failed at the email provider");
    if (err.isRejection) {
      throw new PublicError({
        status: 422,
        code: "VALIDATION_FAILED",
        message: `The email provider rejected the test email: ${err.message}`,
        details: { reason: "PROVIDER_REJECTED", providerStatus: err.providerStatus },
        cause: err,
      });
    }
    throw new PublicError({
      status: 502,
      code: "PROVIDER_UNAVAILABLE",
      message: "The email provider is unavailable. Try the test send again shortly.",
      details: { reason: "PROVIDER_UNAVAILABLE", providerStatus: err.providerStatus },
      expected: true,
      cause: err,
    });
  }

  // Records the version actually rendered. If the template was swapped while
  // this ran, the record is still true, just for a version that is no longer
  // current, and dispatch (which compares test_template_version_id with
  // template_version_id under a row lock) will ask for a new test. No stale
  // unlock is possible.
  let recorded: { testSentAt: Date | null } | undefined;
  try {
    [recorded] = await db
      .update(campaigns)
      .set({
        testSentAt: sql`now()`,
        testSentBy: user.id,
        testTemplateVersionId: campaign.templateVersionId,
        updatedAt: sql`now()`,
      })
      .where(eq(campaigns.id, campaignId))
      .returning({ testSentAt: campaigns.testSentAt });
  } catch (err) {
    log.error({ err, messageId }, "Test email sent but the test send could not be recorded");
    throw new PublicError({
      status: 503,
      code: "PROVIDER_UNAVAILABLE",
      message: "The test email was sent but could not be recorded, so dispatch is still locked. Send the test again.",
      details: { reason: "TEST_SEND_NOT_RECORDED", messageId },
      expected: true,
      cause: err,
    });
  }
  // Deleted while the email was being sent: nothing is left to unlock.
  if (!recorded?.testSentAt) throw new NotFoundError("Campaign not found");
  const sentAt = recorded.testSentAt.toISOString();

  log.info(
    { event: "campaign.test_sent", userId: user.id, templateVersionId: campaign.templateVersionId, messageId },
    "Test email sent"
  );

  return {
    campaignId,
    messageId,
    sentTo: user.email,
    testedTemplateVersionId: campaign.templateVersionId,
    usedSampleRecipient: sample !== undefined,
    sentAt,
  };
}
