/**
 * Who a campaign email is from, and where replies go.
 *
 * The one place that answers this, so the real send (send-chunk), the test
 * send and the release gate cannot disagree about a campaign's sender.
 *
 * Every campaign column is optional (migration 0007): NULL means "use the
 * default", so campaigns created before 0007 keep sending as they did.
 *   From name:  campaigns.from_name      ?? DEFAULT_SENDER_NAME
 *   From email: campaigns.from_email     ?? DEFAULT_SENDER_EMAIL
 *   Reply-To:   campaigns.reply_to_email ?? tracks.default_reply_to ?? none
 *
 * Name and email fall back independently: a campaign that sets only a name
 * sends as that name from the default address.
 */

/** DEFAULT_SENDER_NAME / DEFAULT_SENDER_EMAIL. */
export interface SenderDefaults {
  name: string;
  email: string;
}

/** The campaign's own sender columns, as stored (NULL = not set). */
export interface CampaignSenderFields {
  fromName: string | null;
  fromEmail: string | null;
  replyToEmail: string | null;
}

export interface ResolvedSender {
  /** RFC 5322 From header value, e.g. `"ECX 7.0 Team" <noreply@ecx.com.ng>`. */
  from: string;
  /** The bare From address: what the release gate checks against ALLOWED_SENDER_DOMAINS. */
  fromEmail: string;
  replyTo: string | null;
}

export function resolveSender(
  campaign: CampaignSenderFields,
  trackDefaultReplyTo: string | null | undefined,
  defaults: SenderDefaults
): ResolvedSender {
  const fromEmail = present(campaign.fromEmail) ?? defaults.email;
  const fromName = present(campaign.fromName) ?? defaults.name;
  return {
    from: formatSender(fromName, fromEmail),
    fromEmail,
    replyTo: present(campaign.replyToEmail) ?? present(trackDefaultReplyTo) ?? null,
  };
}

/**
 * RFC 5322 "From". The display name is always quoted: the default
 * "ECX 7.0 Team" contains ".", a special character that is invalid unquoted.
 * Control characters become spaces, so a name can never break the header
 * (campaign create already refuses them; this covers every other source).
 */
export function formatSender(name: string, email: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (cleaned === "") return email;
  return `"${cleaned.replace(/["\\]/g, (c) => `\\${c}`)}" <${email}>`;
}

const present = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};
