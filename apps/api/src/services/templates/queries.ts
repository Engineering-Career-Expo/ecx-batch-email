import { and, asc, desc, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import { z } from "zod";
import { templateStatusEnum, templates, templateVersions, tracks } from "../../db/schema.js";
import { ForbiddenError, NotFoundError, ValidationError } from "../../lib/errors.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import type { Queryable } from "../campaigns/ports.js";
import { getCatalogTemplate } from "./catalog/index.js";
import { renderPreview } from "./renderer.js";

/**
 * Read side of templates for the dashboard: the picker list, one template's
 * detail, and the live preview. Writes (create/edit/publish) are not built.
 *
 * Visibility follows the campaign rule in campaigns/crud.ts: a template-wide
 * template (track_id NULL) can be used by anyone; a track's own template only
 * by ADMIN, CHAIRPERSON and that track's leads. A template the caller cannot
 * see is a 404, so leads cannot discover other tracks' templates by id.
 */

export type TemplateStatus = (typeof templateStatusEnum.enumValues)[number];

export const TEMPLATE_INVALID = {
  TRACK_NOT_FOUND: "TRACK_NOT_FOUND",
  TEMPLATE_TRACK_MISMATCH: "TEMPLATE_TRACK_MISMATCH",
  TEMPLATE_HAS_NO_VERSION: "TEMPLATE_HAS_NO_VERSION",
} as const;

export interface TemplateVersionSummary {
  id: string;
  versionNumber: number;
  subject: string;
  /** Every template-specific variable the version references. */
  variables: string[];
  /** Columns the spreadsheet must provide for the email to read well. */
  requiredVariables: string[];
  createdAt: string;
}

export interface TemplateSummary {
  id: string;
  /** Catalog key, e.g. "interview-invitation"; null for a template not from the catalog. */
  slug: string | null;
  name: string;
  description: string | null;
  /** Null: usable by every track. */
  trackId: string | null;
  status: TemplateStatus;
  /** The version a new campaign pins; null if the template has none, so it cannot be used. */
  latestVersion: TemplateVersionSummary | null;
  updatedAt: string;
}

export interface ListTemplatesFilters {
  /** Defaults to PUBLISHED: the only status a campaign can use. */
  status?: TemplateStatus;
  /** Only templates a campaign on this track can use: its own plus template-wide ones. */
  trackId?: string;
}

/**
 * Written by services/templates/seed.ts. Parsed defensively: the column is
 * free-form jsonb, and a row written another way must not break the list.
 */
const variablesSchemaShape = z
  .object({
    slug: z.string().optional(),
    variables: z.array(z.string()).optional(),
    requiredVariables: z.array(z.string()).optional(),
  })
  .passthrough();

export function readVariablesSchema(value: unknown) {
  const parsed = variablesSchemaShape.safeParse(value);
  const data = parsed.success ? parsed.data : {};
  return {
    slug: data.slug ?? null,
    variables: data.variables ?? [],
    requiredVariables: data.requiredVariables ?? [],
  };
}

const isLead = (user: AuthenticatedUser) => user.role === "TRACK_LEAD";

function canSeeTrack(user: AuthenticatedUser, trackId: string | null): boolean {
  if (trackId === null || !isLead(user)) return true;
  return user.trackIds.includes(trackId);
}

/** The SQL form of canSeeTrack, for list queries. */
function visibleTo(user: AuthenticatedUser): SQL | undefined {
  if (!isLead(user)) return undefined;
  if (user.trackIds.length === 0) return isNull(templates.trackId);
  return or(isNull(templates.trackId), inArray(templates.trackId, user.trackIds));
}

// ---------------------------------------------------------------------------
// List / detail
// ---------------------------------------------------------------------------

/**
 * Not paginated: the catalog is five templates, and track-specific ones add a
 * handful each. Add a cursor (lib/keyset-cursor.ts) if this ever grows past ~100.
 */
export async function listTemplates(
  q: Queryable,
  user: AuthenticatedUser,
  filters: ListTemplatesFilters = {}
): Promise<{ items: TemplateSummary[] }> {
  if (filters.trackId !== undefined && !canSeeTrack(user, filters.trackId)) {
    throw new ForbiddenError("You are not assigned to this track");
  }

  const conditions: (SQL | undefined)[] = [eq(templates.status, filters.status ?? "PUBLISHED"), visibleTo(user)];
  if (filters.trackId !== undefined) {
    conditions.push(or(isNull(templates.trackId), eq(templates.trackId, filters.trackId)));
  }

  const rows = await q
    .select()
    .from(templates)
    .where(and(...conditions))
    .orderBy(asc(templates.name), asc(templates.id));

  const latest = await latestVersions(
    q,
    rows.map((r) => r.id)
  );
  return { items: rows.map((row) => toSummary(row, latest.get(row.id) ?? null)) };
}

export async function getTemplate(q: Queryable, user: AuthenticatedUser, templateId: string): Promise<TemplateSummary> {
  const row = await loadVisibleTemplate(q, user, templateId);
  const latest = await latestVersions(q, [row.id]);
  return toSummary(row, latest.get(row.id) ?? null);
}

async function loadVisibleTemplate(q: Queryable, user: AuthenticatedUser, templateId: string) {
  const [row] = await q.select().from(templates).where(eq(templates.id, templateId)).limit(1);
  if (!row || !canSeeTrack(user, row.trackId)) throw new NotFoundError("Template not found");
  return row;
}

type TemplateRow = typeof templates.$inferSelect;
type VersionRow = typeof templateVersions.$inferSelect;

/** Highest version_number per template, in one query. */
async function latestVersions(q: Queryable, templateIds: string[]): Promise<Map<string, VersionRow>> {
  const latest = new Map<string, VersionRow>();
  if (templateIds.length === 0) return latest;

  const rows = await q
    .select()
    .from(templateVersions)
    .where(inArray(templateVersions.templateId, templateIds))
    .orderBy(asc(templateVersions.templateId), desc(templateVersions.versionNumber));
  for (const row of rows) {
    if (!latest.has(row.templateId)) latest.set(row.templateId, row);
  }
  return latest;
}

function toSummary(row: TemplateRow, version: VersionRow | null): TemplateSummary {
  const schema = version ? readVariablesSchema(version.variablesSchema) : null;
  // The columns are authoritative. The fallbacks cover a catalog row seeded
  // before migration 0007 that the seed has not been re-run on yet.
  const slug = row.slug ?? schema?.slug ?? null;
  return {
    id: row.id,
    slug,
    name: row.name,
    description: row.description ?? (slug ? (getCatalogTemplate(slug)?.description ?? null) : null),
    trackId: row.trackId,
    status: row.status,
    latestVersion:
      version && schema
        ? {
            id: version.id,
            versionNumber: version.versionNumber,
            subject: version.subject,
            variables: schema.variables,
            requiredVariables: schema.requiredVariables,
            createdAt: version.createdAt.toISOString(),
          }
        : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

export interface PreviewTemplateInput {
  /**
   * Merge data to render with. Omitted: the catalog's sample data for a
   * catalog template, otherwise nothing.
   */
  sampleData?: Record<string, unknown>;
  recipient?: { fullName?: string; email?: string };
  /**
   * Track whose branding to apply. Omitted: the template's own track. Null:
   * no track branding (the ECX default), whatever the template's track.
   */
  trackId?: string | null;
}

export interface TemplatePreview {
  templateId: string;
  versionId: string;
  subject: string;
  /** A full HTML document. Show it in a sandboxed iframe (srcdoc), never inline. */
  html: string;
  text: string;
  /** The merge data the preview used, so the UI can show and edit it. */
  sampleData: Record<string, unknown>;
  /** Required variables blank or absent in sampleData: these would read badly in a real send. */
  missingVariables: string[];
}

/**
 * Renders the template's latest version through the same code path as a real
 * send (renderer.renderPreview), with an inert unsubscribe link. Pure CPU: the
 * stored HTML is already compiled, so no MJML runs here.
 */
export async function previewTemplate(
  q: Queryable,
  user: AuthenticatedUser,
  templateId: string,
  input: PreviewTemplateInput,
  now: Date = new Date()
): Promise<TemplatePreview> {
  const template = await loadVisibleTemplate(q, user, templateId);
  const version = (await latestVersions(q, [template.id])).get(template.id);
  if (!version) {
    throw new ValidationError("This template has no version to preview.", {
      reason: TEMPLATE_INVALID.TEMPLATE_HAS_NO_VERSION,
    });
  }

  const brandTrackId = input.trackId === undefined ? template.trackId : input.trackId;
  if (template.trackId && brandTrackId !== template.trackId) {
    // A campaign could not pair them either (crud.ts TEMPLATE_TRACK_MISMATCH).
    throw new ValidationError("This template belongs to a different track.", {
      reason: TEMPLATE_INVALID.TEMPLATE_TRACK_MISMATCH,
    });
  }
  const brand = brandTrackId ? await loadBrand(q, user, brandTrackId) : undefined;

  const schema = readVariablesSchema(version.variablesSchema);
  const sampleData = input.sampleData ?? (schema.slug ? { ...getCatalogTemplate(schema.slug)?.sampleData } : {});

  const rendered = renderPreview({
    templateVersion: { id: version.id, subject: version.subject, compiledHtml: version.compiledHtml },
    sampleData,
    recipient: {
      email: input.recipient?.email,
      fullName: input.recipient?.fullName,
    },
    brand,
    now,
  });

  return {
    templateId: template.id,
    versionId: version.id,
    ...rendered,
    sampleData,
    missingVariables: schema.requiredVariables.filter((name) => isBlank(sampleData[name])),
  };
}

async function loadBrand(q: Queryable, user: AuthenticatedUser, trackId: string) {
  if (!canSeeTrack(user, trackId)) throw new ForbiddenError("You are not assigned to this track");
  const [track] = await q
    .select({ trackName: tracks.name, primaryColor: tracks.brandPrimaryColor, logoUrl: tracks.logoUrl })
    .from(tracks)
    .where(eq(tracks.id, trackId))
    .limit(1);
  if (!track) throw new ValidationError("Track not found.", { reason: TEMPLATE_INVALID.TRACK_NOT_FOUND });
  return track;
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}
