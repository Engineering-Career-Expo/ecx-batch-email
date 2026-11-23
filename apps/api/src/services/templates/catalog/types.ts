/**
 * A pre-built catalog template. Bodies live in TypeScript, not .mjml files, so
 * they ship inside the serverless bundle with no filesystem reads.
 *
 * The catalog is the SEED for the templates/template_versions tables: each
 * entry is compiled with compileTemplate() and stored as version 1. Campaigns
 * always send from a stored version, never from this source directly, so
 * editing a file here can never change an email that is already in flight.
 */
export interface CatalogTemplate {
  /** Stable key used by the API and the live preview frame. */
  slug: string;
  name: string;
  description: string;
  subject: string;
  preheader: string;
  /** Sequence of <mj-section> elements; see master-layout.ts for the rules. */
  bodyMjml: string;
  /** Columns the spreadsheet must provide for this template to read well. */
  requiredVariables: string[];
  /** Example merge data for the dashboard preview and for tests. */
  sampleData: Record<string, unknown>;
}
