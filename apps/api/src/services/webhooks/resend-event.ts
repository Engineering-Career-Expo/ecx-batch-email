import { z } from "zod";

/**
 * Parses a Resend webhook payload into the few fields the receiver acts on.
 *
 * Pure and total: it never throws. By the time this runs the Svix signature
 * has been verified, so the payload is genuinely from Resend, and anything it
 * cannot use must be RECORDED and acknowledged, not rejected. A 4xx would make
 * Svix give up on an event we might later want to replay; a 5xx would make it
 * redeliver the same unusable bytes for days.
 *
 * Shape (Resend docs, webhooks/emails/*):
 *   { type, created_at, data: { email_id, to: string[], tags: { name: value },
 *     bounce?: { type, subType, message } } }
 *
 * Tags are documented as an object map. The array form the send API accepts
 * ([{ name, value }]) is also normalised, so a change in either direction on
 * Resend's side does not silently unmap every event.
 */

/** Tag names this service sets on outgoing mail (send-chunk and test-send). */
export const TAG = {
  CAMPAIGN_ID: "campaign_id",
  RECIPIENT_ID: "recipient_id",
  TEST: "test",
} as const;

export interface ResendEvent {
  /** e.g. "email.delivered". Unknown types are kept; the state machine ignores them. */
  type: string;
  /** Resend's email ID, matched against campaign_recipients.resend_message_id. */
  emailId: string | null;
  /** Destination addresses exactly as Resend reported them (not normalised). */
  to: string[];
  /** Both present and valid UUIDs, or both null: a half pair is not trusted. */
  campaignId: string | null;
  recipientId: string | null;
  /** Set on test sends (test-send.ts), which never correspond to a recipient. */
  isTest: boolean;
  bounce: { type: string | null; subType: string | null } | null;
  /** The provider's own event time; null when absent or unparseable. */
  providerEventAt: Date | null;
  /** Tag values present but unusable; logged so a sender bug is visible. */
  tagIssues: string[];
}

export type ParseResult =
  | { ok: true; event: ResendEvent }
  | { ok: false; type: string | null; reason: string };

const optionalString = z.string().min(1).optional().catch(undefined);

const envelopeSchema = z.object({
  type: z.string().min(1),
  created_at: z.unknown().optional(),
  data: z
    .object({
      email_id: optionalString,
      to: z.unknown().optional(),
      tags: z.unknown().optional(),
      bounce: z.unknown().optional(),
    })
    .passthrough(),
});

const uuidSchema = z.string().uuid();

export function parseResendEvent(payload: unknown): ParseResult {
  const parsed = envelopeSchema.safeParse(payload);
  if (!parsed.success) {
    const type = readType(payload);
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "payload";
    return { ok: false, type, reason: `${where}: ${issue?.message ?? "invalid"}` };
  }

  const { type, created_at, data } = parsed.data;
  const tags = readTags(data.tags);
  const tagIssues: string[] = [];

  const campaignTag = tags.get(TAG.CAMPAIGN_ID);
  const recipientTag = tags.get(TAG.RECIPIENT_ID);
  const campaignId = validUuid(campaignTag, TAG.CAMPAIGN_ID, tagIssues);
  const recipientId = validUuid(recipientTag, TAG.RECIPIENT_ID, tagIssues);

  // Tag mapping needs the pair. One without the other cannot be checked
  // against a campaign, so neither is used and the email_id fallback applies.
  const pairComplete = campaignId !== null && recipientId !== null;
  if (!pairComplete && recipientId !== null) tagIssues.push(`${TAG.RECIPIENT_ID} without ${TAG.CAMPAIGN_ID}`);

  return {
    ok: true,
    event: {
      type,
      emailId: data.email_id ?? null,
      to: readAddresses(data.to),
      campaignId: pairComplete ? campaignId : null,
      recipientId: pairComplete ? recipientId : null,
      isTest: tags.get(TAG.TEST) === "true",
      bounce: readBounce(data.bounce),
      providerEventAt: readDate(created_at),
      tagIssues,
    },
  };
}

function readType(payload: unknown): string | null {
  if (payload && typeof payload === "object" && "type" in payload) {
    const { type } = payload as { type: unknown };
    if (typeof type === "string" && type.length > 0) return type;
  }
  return null;
}

function readTags(raw: unknown): Map<string, string> {
  const tags = new Map<string, string>();
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (entry && typeof entry === "object") {
        const { name, value } = entry as { name?: unknown; value?: unknown };
        if (typeof name === "string" && typeof value === "string") tags.set(name, value);
      }
    }
  } else if (raw && typeof raw === "object") {
    for (const [name, value] of Object.entries(raw)) {
      if (typeof value === "string") tags.set(name, value);
    }
  }
  return tags;
}

/**
 * A tag value is only used once it is a well-formed UUID. Passing an
 * arbitrary string to a uuid column makes Postgres raise 22P02, which would
 * surface as a 500 and have Svix redeliver the same event for days.
 */
function validUuid(value: string | undefined, name: string, issues: string[]): string | null {
  if (value === undefined) return null;
  if (uuidSchema.safeParse(value).success) return value.toLowerCase();
  issues.push(`${name} is not a UUID`);
  return null;
}

function readAddresses(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((value): value is string => typeof value === "string" && value.length > 0);
}

function readBounce(raw: unknown): ResendEvent["bounce"] {
  if (!raw || typeof raw !== "object") return null;
  const { type, subType } = raw as { type?: unknown; subType?: unknown };
  return {
    type: typeof type === "string" && type.length > 0 ? type : null,
    subType: typeof subType === "string" && subType.length > 0 ? subType : null,
  };
}

function readDate(raw: unknown): Date | null {
  if (typeof raw !== "string") return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}
