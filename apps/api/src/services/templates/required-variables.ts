import { and, eq, sql } from "drizzle-orm";
import { campaignRecipients, templateVersions } from "../../db/schema.js";
import type { Queryable } from "../campaigns/ports.js";
import { readVariablesSchema } from "./queries.js";
import { buildTemplateData } from "./renderer.js";

/**
 * The dispatch gate's half of required variables: which of a template
 * version's required merge variables some PENDING recipients have no value for.
 *
 * The renderer compiles with `strict: false`, so a missing value renders as an
 * empty string, not an error. Without this check an interview invitation sent
 * from a sheet with no meet_url column would reach every recipient with no
 * link in it.
 */

export interface MissingVariable {
  name: string;
  /** PENDING recipients with no value, or only whitespace, for this variable. */
  missing: number;
}

/**
 * Variables the renderer always supplies, so a template may list them as
 * required without the spreadsheet providing them. Read off buildTemplateData
 * itself (with no merge data, its keys are exactly the system ones) so a
 * system variable added there is never reported missing here. `subject` is
 * passed to the HTML body by renderChunk, outside buildTemplateData.
 */
const SYSTEM_VARIABLES: ReadonlySet<string> = new Set([
  ...Object.keys(buildTemplateData({ id: "", email: "" }, undefined, "", new Date(0))),
  "subject",
]);

/**
 * Required variables of `templateVersionId` that at least one PENDING
 * recipient of the campaign lacks, most-missing first (ties in the template's
 * order). Empty when none are missing, when the version requires nothing, or
 * when the version does not exist.
 *
 * Run it on the dispatch transaction: the campaign's template can be swapped
 * after upload, so only a check under the campaign lock is authoritative.
 */
export async function findMissingRequiredVariables(
  q: Queryable,
  campaignId: string,
  templateVersionId: string
): Promise<MissingVariable[]> {
  const [version] = await q
    .select({ variablesSchema: templateVersions.variablesSchema })
    .from(templateVersions)
    .where(eq(templateVersions.id, templateVersionId))
    .limit(1);
  if (!version) return [];

  // A Set: a hand-written schema may list a name twice, and it must not be
  // counted, or reported, twice.
  const names = [...new Set(readVariablesSchema(version.variablesSchema).requiredVariables)].filter(
    (name) => !SYSTEM_VARIABLES.has(name)
  );
  if (names.length === 0) return [];

  // One pass over the campaign's PENDING recipients, one count per variable.
  // Names are bound parameters, never SQL text: they come from a jsonb column.
  // Blank matches the template preview's isBlank: absent, JSON null, or only
  // whitespace (any whitespace, not just the spaces trim() removes).
  const counts = Object.fromEntries(
    names.map((name, i) => [
      `v${i}`,
      sql<number>`(count(*) filter (where coalesce(${campaignRecipients.mergeData} ->> ${name}::text, '') ~ '^[[:space:]]*$'))::int`,
    ])
  );
  const [row] = await q
    .select(counts)
    .from(campaignRecipients)
    .where(and(eq(campaignRecipients.campaignId, campaignId), eq(campaignRecipients.status, "PENDING")));

  return names
    .map((name, i) => ({ name, missing: Number(row?.[`v${i}`] ?? 0) }))
    .filter((v) => v.missing > 0)
    .sort((a, b) => b.missing - a.missing);
}
