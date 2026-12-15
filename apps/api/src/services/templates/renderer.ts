import type { TemplateDelegate } from "handlebars";
import { templateEngine } from "./helpers.js";
import { DEFAULT_BRAND_COLOR } from "./master-layout.js";
import { toPlainText } from "./plaintext.js";
import type {
  BrandContext,
  RecipientData,
  RenderChunkContext,
  ResendBatchEmailItem,
  TemplateVersion,
} from "./types.js";

/**
 * Send-time rendering. Contract 2 (PROJECT_STRUCTURE_AND_OWNERSHIP.md s4):
 * pure and synchronous, Handlebars only, no network and no MJML.
 *
 * Deterministic: the same version, recipients and context (with `now` fixed)
 * always produce byte-identical payloads. That matters beyond testing — the
 * chunk's Resend Idempotency-Key is stable across retries, and Resend answers
 * 409 if a retry sends a DIFFERENT payload under the same key.
 */

interface CompiledVersion {
  subject: TemplateDelegate;
  html: TemplateDelegate;
}

/**
 * template_versions rows are immutable, so compiled delegates are cached by id.
 * Bounded, because a warm serverless instance can see many versions over its
 * life; insertion order makes eviction approximately least-recently-added.
 */
const MAX_CACHED_VERSIONS = 50;
const compiledVersions = new Map<string, CompiledVersion>();

function compiledFor(version: TemplateVersion): CompiledVersion {
  const cached = compiledVersions.get(version.id);
  if (cached) return cached;

  const compiled: CompiledVersion = {
    // Subjects are plain text, not HTML: escaping would turn "Q&A" into "Q&amp;A".
    subject: templateEngine.compile(version.subject, { noEscape: true }),
    html: templateEngine.compile(version.compiledHtml, { strict: false }),
  };

  if (compiledVersions.size >= MAX_CACHED_VERSIONS) {
    const oldest = compiledVersions.keys().next().value;
    if (oldest !== undefined) compiledVersions.delete(oldest);
  }
  compiledVersions.set(version.id, compiled);
  return compiled;
}

/** Test hook: forget compiled versions. */
export function clearRenderCache(): void {
  compiledVersions.clear();
}

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/**
 * The colour lands inside style attributes, so anything but a strict hex value
 * is replaced: a track colour of `red;background:url(...)` must not become CSS.
 */
export const safeBrandColor = (color: string | null | undefined): string =>
  color && HEX_COLOR.test(color.trim()) ? color.trim() : DEFAULT_BRAND_COLOR;

/** Only https logos: an http image is blocked or warned about by most clients. */
const safeLogoUrl = (url: string | null | undefined): string =>
  url && /^https:\/\/\S+$/i.test(url.trim()) ? url.trim() : "";

/** A subject is a header: a CR/LF from merge data must not start a new one. */
const singleLine = (text: string): string => text.replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim();

/**
 * Fixes the casing of one word of a name typed in a single case: "ADAEZE" and
 * "adaeze" both become "Adaeze", and each part after a hyphen, apostrophe or
 * full stop is capitalised too ("O'NEIL" -> "O'Neil", "ada-eze" -> "Ada-Eze",
 * "j.r." -> "J.R.").
 *
 * A word in mixed case is left exactly as typed: "McDonald" and "DeLeon" are
 * deliberate, and guessing would break them.
 */
export function normalizeNameWord(word: string): string {
  const hasUpper = /\p{Lu}/u.test(word);
  const hasLower = /\p{Ll}/u.test(word);
  if (hasUpper === hasLower) return word; // mixed case, or no cased letters at all
  return word.toLowerCase().replace(/(^|[-'’.])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

const normalizeName = (name: string): string =>
  name.trim().replace(/\s+/g, " ").split(" ").map(normalizeNameWord).join(" ");

function splitName(recipient: RecipientData): { first: string; last: string; full: string } {
  const first = normalizeName(recipient.firstName ?? "");
  const last = normalizeName(recipient.lastName ?? "");
  if (first || last) return { first, last, full: [first, last].filter(Boolean).join(" ") };

  const full = normalizeName(recipient.fullName ?? "");
  const [head = "", ...rest] = full.split(" ");
  return { first: head, last: rest.join(" "), full };
}

/**
 * Template data for one recipient. Merge data first, system variables last, so
 * a spreadsheet column can never override unsubscribe_url, email or branding.
 */
export function buildTemplateData(
  recipient: RecipientData,
  brand: BrandContext | undefined,
  unsubscribeUrl: string,
  now: Date
): Record<string, unknown> {
  const name = splitName(recipient);
  return {
    ...(recipient.mergeData ?? {}),
    email: recipient.email,
    first_name: name.first,
    last_name: name.last,
    full_name: name.full,
    track_name: brand?.trackName?.trim() ?? "",
    brand_color: safeBrandColor(brand?.primaryColor),
    logo_url: safeLogoUrl(brand?.logoUrl),
    unsubscribe_url: unsubscribeUrl,
    current_year: String(now.getUTCFullYear()),
  };
}

export function renderChunk(
  templateVersion: TemplateVersion,
  recipients: RecipientData[],
  context: RenderChunkContext
): ResendBatchEmailItem[] {
  if (recipients.length > 100) {
    // Resend's batch endpoint takes at most 100; the planner should never build more.
    throw new RangeError(`renderChunk received ${recipients.length} recipients; the Resend batch limit is 100`);
  }

  const compiled = compiledFor(templateVersion);
  const now = context.now ?? new Date();

  return recipients.map((recipient) => {
    const unsubscribeUrl = context.unsubscribeUrl(recipient);
    const data = buildTemplateData(recipient, context.brand, unsubscribeUrl, now);

    const subject = singleLine(compiled.subject(data));
    const html = compiled.html({ ...data, subject });

    const item: ResendBatchEmailItem = {
      from: context.from,
      to: [recipient.email],
      subject,
      html,
      text: toPlainText(html),
      headers: {
        // RFC 2369 + RFC 8058 one-click unsubscribe. Gmail and Yahoo require
        // both headers for bulk senders.
        "List-Unsubscribe": `<${unsubscribeUrl}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
      // Lets the webhook map delivery events back even if the batch response
      // (with Resend's message ids) was lost before the DB commit.
      tags: [
        { name: "campaign_id", value: context.campaignId },
        { name: "recipient_id", value: recipient.id },
      ],
    };
    if (context.replyTo) item.replyTo = context.replyTo;
    return item;
  });
}

export interface PreviewInput {
  templateVersion: TemplateVersion;
  /** Sample merge data, e.g. row 1 of the uploaded spreadsheet. */
  sampleData?: Record<string, unknown>;
  recipient?: Partial<RecipientData>;
  brand?: BrandContext;
  now?: Date;
}

/**
 * Rendered subject/HTML/text for the dashboard's live preview frame. Uses the
 * same code path as sending, with an inert unsubscribe link.
 */
export function renderPreview(input: PreviewInput): { subject: string; html: string; text: string } {
  const recipient: RecipientData = {
    id: "preview",
    email: input.recipient?.email ?? "preview@example.com",
    firstName: input.recipient?.firstName,
    lastName: input.recipient?.lastName,
    fullName: input.recipient?.fullName ?? "Ada Lovelace",
    mergeData: { ...(input.sampleData ?? {}), ...(input.recipient?.mergeData ?? {}) },
  };

  const [item] = renderChunk(input.templateVersion, [recipient], {
    campaignId: "preview",
    from: "preview",
    brand: input.brand,
    unsubscribeUrl: () => "#",
    now: input.now,
  });
  return { subject: item!.subject, html: item!.html, text: item!.text };
}
