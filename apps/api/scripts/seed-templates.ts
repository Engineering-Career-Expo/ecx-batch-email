/**
 * Loads the five catalog templates into the database as PUBLISHED, version 1,
 * so campaigns can be created from them.
 *
 *   npm --prefix apps/api run templates:seed
 *
 * Safe to run again: templates already stored are reported and left alone.
 *
 * Uses the DATABASE_URL in apps/api/.env, like the app itself. To seed another
 * database, set DATABASE_URL in the shell for this one command.
 */
import { db } from "../src/db/index.js";
import { TemplateCompileError } from "../src/services/templates/compiler.js";
import { seedCatalogTemplates } from "../src/services/templates/seed.js";

/** host:port/database, never the credentials. */
function describeTarget(url: string | undefined): string {
  try {
    const parsed = new URL(url ?? "");
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return "(unparseable DATABASE_URL)";
  }
}

async function main(): Promise<void> {
  console.log(`Seeding catalog templates into ${describeTarget(process.env.DATABASE_URL)}`);

  const results = await seedCatalogTemplates(db);
  for (const r of results) {
    console.log(`  ${r.outcome === "created" ? "created" : "exists "}  ${r.slug.padEnd(24)} template ${r.templateId}  version ${r.versionId}`);
  }

  const created = results.filter((r) => r.outcome === "created").length;
  console.log(`Done: ${created} created, ${results.length - created} already present.`);
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    if (err instanceof TemplateCompileError) {
      console.error(`Error: ${err.message}`);
      for (const issue of err.issues) console.error(`  - ${issue.message}${issue.line ? ` (line ${issue.line})` : ""}`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });
