import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/index.js";
import { TEMPLATE_CATALOG, renderPreview, type CatalogTemplate } from "../../src/services/templates/index.js";
import { seedCatalogTemplates } from "../../src/services/templates/seed.js";
import { databaseAvailable, testSql } from "../helpers/db.js";

const available = await databaseAvailable();
const sql = testSql();

const NAMES = TEMPLATE_CATALOG.map((t) => t.name);
const SLUGS = TEMPLATE_CATALOG.map((t) => t.slug);

/** Catalog templates as stored, with their versions. Only template-wide rows are the seed's. */
async function storedCatalog() {
  return sql<
    {
      template_id: string;
      name: string;
      slug: string | null;
      description: string | null;
      status: string;
      track_id: string | null;
      subject: string;
      version_id: string | null;
      version_number: number | null;
      compiled_html: string | null;
      variables_schema: { slug: string; variables: string[]; requiredVariables: string[] } | null;
    }[]
  >`
    select t.id as template_id, t.name, t.slug, t.description, t.status, t.track_id, t.subject,
           v.id as version_id, v.version_number, v.compiled_html, v.variables_schema
    from templates t
    left join template_versions v on v.template_id = t.id
    where t.name in ${sql(NAMES)} and t.track_id is null
    order by t.name, v.version_number
  `;
}

describe.skipIf(!available)("catalog template seed against real Postgres", () => {
  beforeEach(async () => {
    // Versions cascade with their template.
    await sql`delete from templates where (name in ${sql(NAMES)} and track_id is null) or slug in ${sql(SLUGS)}`;
  });

  afterAll(async () => {
    await sql`delete from templates where (name in ${sql(NAMES)} and track_id is null) or slug in ${sql(SLUGS)}`;
    await sql.end();
  });

  it("stores every catalog template as PUBLISHED, template-wide, with a compiled version 1", async () => {
    const results = await seedCatalogTemplates(db);

    expect(results.map((r) => r.outcome)).toEqual(TEMPLATE_CATALOG.map(() => "created"));

    const rows = await storedCatalog();
    expect(rows).toHaveLength(TEMPLATE_CATALOG.length);
    for (const entry of TEMPLATE_CATALOG) {
      const row = rows.find((r) => r.name === entry.name)!;
      expect(row, entry.slug).toBeDefined();
      expect(row.slug).toBe(entry.slug);
      expect(row.description).toBe(entry.description);
      expect(row.status).toBe("PUBLISHED");
      expect(row.track_id).toBeNull();
      expect(row.version_number).toBe(1);
      expect(row.compiled_html).toContain("<html");
      expect(row.variables_schema).toMatchObject({ slug: entry.slug, requiredVariables: entry.requiredVariables });
      expect(row.variables_schema!.variables).toEqual(expect.arrayContaining(entry.requiredVariables));
    }
  });

  it("returns the IDs it stored", async () => {
    const results = await seedCatalogTemplates(db);
    const rows = await storedCatalog();

    for (const r of results) {
      const row = rows.find((x) => x.template_id === r.templateId);
      expect(row?.version_id, r.slug).toBe(r.versionId);
    }
  });

  it("is safe to run again: nothing new is inserted and the same IDs come back", async () => {
    const first = await seedCatalogTemplates(db);
    const second = await seedCatalogTemplates(db);

    expect(second.map((r) => r.outcome)).toEqual(TEMPLATE_CATALOG.map(() => "exists"));
    expect(second.map((r) => r.versionId)).toEqual(first.map((r) => r.versionId));
    expect(await storedCatalog()).toHaveLength(TEMPLATE_CATALOG.length);
  });

  it("inserts each template exactly once when two runs overlap", async () => {
    const runs = await Promise.all([seedCatalogTemplates(db), seedCatalogTemplates(db)]);

    const created = runs.flat().filter((r) => r.outcome === "created");
    expect(created).toHaveLength(TEMPLATE_CATALOG.length);
    expect(await storedCatalog()).toHaveLength(TEMPLATE_CATALOG.length);
  });

  it("adds version 1 to a stored template that has none, instead of a second template", async () => {
    const entry = TEMPLATE_CATALOG[0]!;
    await sql`
      insert into templates (name, subject, mjml_content, status)
      values (${entry.name}, ${entry.subject}, ${entry.bodyMjml}, 'PUBLISHED')
    `;

    const results = await seedCatalogTemplates(db);

    expect(results.find((r) => r.slug === entry.slug)?.outcome).toBe("created");
    const rows = (await storedCatalog()).filter((r) => r.name === entry.name);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.version_number).toBe(1);
  });

  it("finds a stored template by slug, so a renamed catalog entry is not seeded twice", async () => {
    const first = await seedCatalogTemplates(db);
    const entry = TEMPLATE_CATALOG[0]!;
    await sql`update templates set name = ${entry.name + " (old name)"} where slug = ${entry.slug}`;

    const second = await seedCatalogTemplates(db);

    const again = second.find((r) => r.slug === entry.slug)!;
    expect(again.outcome).toBe("exists");
    expect(again.versionId).toBe(first.find((r) => r.slug === entry.slug)!.versionId);
    const [{ count }] = await sql<{ count: number }[]>`select count(*)::int as count from templates where slug = ${entry.slug}`;
    expect(count).toBe(1);
  });

  it("adopts a row seeded before the slug column existed and fills in its slug and description", async () => {
    const entry = TEMPLATE_CATALOG[0]!;
    const [legacy] = await sql<{ id: string }[]>`
      insert into templates (name, subject, mjml_content, status)
      values (${entry.name}, ${entry.subject}, ${entry.bodyMjml}, 'PUBLISHED')
      returning id
    `;
    await sql`
      insert into template_versions (template_id, version_number, subject, mjml_content, compiled_html)
      values (${legacy!.id}, 1, ${entry.subject}, ${entry.bodyMjml}, '<html></html>')
    `;

    const results = await seedCatalogTemplates(db);

    const adopted = results.find((r) => r.slug === entry.slug)!;
    expect(adopted).toMatchObject({ outcome: "exists", templateId: legacy!.id });
    const rows = (await storedCatalog()).filter((r) => r.name === entry.name);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ slug: entry.slug, description: entry.description });
  });

  it("writes nothing when any catalog entry fails to compile", async () => {
    const broken: CatalogTemplate = { ...TEMPLATE_CATALOG[1]!, bodyMjml: "<mj-section>{{#if x}}</mj-section>" };

    await expect(seedCatalogTemplates(db, [TEMPLATE_CATALOG[0]!, broken])).rejects.toThrow(/failed to compile/i);
    expect(await storedCatalog()).toHaveLength(0);
  });

  it("stores a version that renders with the catalog's sample data", async () => {
    await seedCatalogTemplates(db);
    const rows = await storedCatalog();

    for (const entry of TEMPLATE_CATALOG) {
      const row = rows.find((r) => r.name === entry.name)!;
      const out = renderPreview({
        templateVersion: { id: row.version_id!, subject: row.subject, compiledHtml: row.compiled_html! },
        sampleData: entry.sampleData,
        recipient: { fullName: "Adaeze Okafor" },
      });
      expect(out.subject, entry.slug).not.toContain("{{");
      expect(out.html, entry.slug).toContain("Adaeze");
    }
  });
});
