import type { templateVersions } from "../../db/schema.js";

/**
 * The slice of a template_versions row the send path needs. Versions are
 * immutable once written, which is what makes caching their compiled
 * Handlebars functions by id safe.
 */
export type TemplateVersion = Pick<typeof templateVersions.$inferSelect, "id" | "subject" | "compiledHtml">;

/**
 * One recipient as renderChunk needs it. Deliberately decoupled from the
 * campaign_recipients row shape: the data layer maps its columns into this, so
 * schema renames (recipient_name vs first_name/last_name) never reach here.
 */
export interface RecipientData {
  id: string;
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  /** Used to derive first/last name when those are not stored separately. */
  fullName?: string | null;
  /** Arbitrary spreadsheet columns, available to templates by key. */
  mergeData?: Record<string, unknown> | null;
}

/** Track branding injected into the master layout. */
export interface BrandContext {
  /** Shown in the footer and available as {{track_name}}. */
  trackName?: string | null;
  /** Hex colour (#rgb or #rrggbb). Anything else falls back to the ECX default. */
  primaryColor?: string | null;
  /** https:// URL of the header logo. Anything else shows the text wordmark. */
  logoUrl?: string | null;
}

/**
 * Campaign-level inputs. The PRD contract names (templateVersion, recipients);
 * this third argument carries what those two cannot know: who it is from, the
 * track branding, and how to sign each recipient's unsubscribe link.
 */
export interface RenderChunkContext {
  campaignId: string;
  /** RFC 5322 sender, e.g. `ECX 7.0 Team <noreply@ecx.com.ng>`. */
  from: string;
  replyTo?: string | null;
  brand?: BrandContext;
  /**
   * Returns the absolute one-click unsubscribe URL for a recipient. Injected so
   * the renderer stays pure (no env, no secrets); production passes
   * createUnsubscribeUrlBuilder() from ./unsubscribe.ts.
   */
  unsubscribeUrl: (recipient: RecipientData) => string;
  /** Fixed clock for {{current_year}}; defaults to now. Pass it for determinism. */
  now?: Date;
}

export interface ResendTag {
  name: string;
  value: string;
}

/**
 * One element of a Resend batch request (POST /emails/batch). Structurally
 * compatible with the SDK's CreateBatchOptions element.
 */
export interface ResendBatchEmailItem {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  headers: Record<string, string>;
  tags: ResendTag[];
}
