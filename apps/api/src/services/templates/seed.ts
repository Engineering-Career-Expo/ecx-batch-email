import { and, eq, isNull, sql } from "drizzle-orm";
import { templates, templateVersions } from "../../db/schema.js";
import type { Database, Queryable } from "../campaigns/ports.js";
import { TEMPLATE_CATALOG, type CatalogTemplate } from "./catalog/index.js";
import { compileTemplate } from "./compiler.js";

/**
 * Loads the pre-built catalog (catalog/*.ts) into templates/template_versions,
 * so campaigns can be created from it. The catalog is the seed; campaigns only
 * ever send from the stored version.
 *
 * Every entry is compiled before anything is written, so a template that fails
 * to compile aborts the whole seed with nothing inserted. All inserts run in one
 * transaction under an advisory lock, so two runs at once cannot both insert.
 *
 * Safe to run again: an entry that is already stored is reported and left alone.
 */

/** Stored in template_versions.variables_schema. */
export interface CatalogVariablesSchema {
  /** The catalog key, until templates gets its own slug column. */
  slug: string;
  /** Every template-specific variable the compiled template references. */
  variables: string[];
  /** Columns the spreadsheet must provide for the template to read well. */
  requiredVariables: string[];
}

export interface SeededTemplate {
  slug: string;
  name: string;
  templateId: string;
  versionId: string;
  outcome: "created" | "exists";
}

/** pg_advisory_xact_lock key: any stable bigint unique to this job. */
const SEED_LOCK_KEY = sql`hashtext('ecx:seed-catalog-templates')`;

export async function seedCatalogTemplates(
  db: Database,
  catalog: readonly CatalogTemplate[] = TEMPLATE_CATALOG
): Promise<SeededTemplate[]> {
  const compiled = catalog.map((entry) => ({ entry, output: compileTemplate(entry) }));

  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SEED_LOCK_KEY})`);

    const results: SeededTemplate[] = [];
    for (const { entry, output } of compiled) {
      const existing = await findCatalogTemplate(tx, entry);
      if (existing?.versionId) {
        results.push({
          slug: entry.slug,
          name: entry.name,
          templateId: existing.templateId,
          versionId: existing.versionId,
          outcome: "exists",
        });
        continue;
      }

      // A template row with no version (a half-finished manual insert) gets its
      // version 1 here rather than a second template row beside it.
      const templateId =
        existing?.templateId ??
        (
          await tx
            .insert(templates)
            .values({
              name: entry.name,
              subject: entry.subject,
              mjmlContent: entry.bodyMjml,
              status: "PUBLISHED",
              trackId: null,
            })
            .returning({ id: templates.id })
        )[0]!.id;

      const variablesSchema: CatalogVariablesSchema = {
        slug: entry.slug,
        variables: output.variables,
        requiredVariables: entry.requiredVariables,
      };
      const [version] = await tx
        .insert(templateVersions)
        .values({
          templateId,
          versionNumber: 1,
          subject: output.subject,
          mjmlContent: entry.bodyMjml,
          compiledHtml: output.compiledHtml,
          variablesSchema,
        })
        .returning({ id: templateVersions.id });

      results.push({ slug: entry.slug, name: entry.name, templateId, versionId: version!.id, outcome: "created" });
    }
    return results;
  });
}

/**
 * The stored copy of a catalog entry: a template-wide (track_id IS NULL)
 * template with the catalog name. Switch to the slug column once it exists.
 */
async function findCatalogTemplate(
  q: Queryable,
  entry: CatalogTemplate
): Promise<{ templateId: string; versionId: string | null } | null> {
  const [row] = await q
    .select({ templateId: templates.id, versionId: templateVersions.id })
    .from(templates)
    .leftJoin(templateVersions, eq(templateVersions.templateId, templates.id))
    .where(and(eq(templates.name, entry.name), isNull(templates.trackId)))
    .orderBy(sql`${templateVersions.versionNumber} desc nulls last`)
    .limit(1);
  return row ?? null;
}
