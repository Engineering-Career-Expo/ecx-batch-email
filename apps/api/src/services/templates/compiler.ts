import mjml2html from "mjml";
import { HELPER_NAMES, templateEngine } from "./helpers.js";
import { BRAND_COLOR_SENTINEL, SYSTEM_VARIABLES, wrapInMasterLayout } from "./master-layout.js";

/**
 * Save-time compilation: MJML -> HTML, once per template version.
 *
 * PRD v2 s6.4.2: MJML is slow and must never run on the dispatch path. This
 * runs when a template is created or published, and its output is stored in
 * template_versions.compiled_html. renderChunk only ever interpolates that
 * stored HTML with Handlebars.
 *
 * Everything that can be wrong with a template is caught here, at save time,
 * where a human is looking — not at send time, where it would fail 100
 * recipients at once.
 */

export interface CompileTemplateInput {
  /** Template body: a sequence of <mj-section> elements (see master-layout.ts). */
  bodyMjml: string;
  /** Subject line; may use Handlebars, e.g. "Interview invitation, {{first_name}}". */
  subject: string;
  /** Inbox preview text; may use Handlebars. */
  preheader?: string;
}

export interface CompiledTemplate {
  /** Store in template_versions.compiled_html. */
  compiledHtml: string;
  /** Store in template_versions.subject. */
  subject: string;
  /**
   * Template-specific variables, i.e. everything referenced that is not a
   * system variable. Store in template_versions.variables_schema; the upload
   * flow and preview use it to tell a chairperson which columns are needed.
   */
  variables: string[];
}

export interface TemplateIssue {
  message: string;
  line?: number;
}

export class TemplateCompileError extends Error {
  readonly issues: TemplateIssue[];

  constructor(issues: TemplateIssue[]) {
    super(`Template failed to compile: ${issues.map((issue) => issue.message).join("; ")}`);
    this.name = "TemplateCompileError";
    this.issues = issues;
  }
}

const BLOCK_OPEN = /\{\{~?#/g;

export function compileTemplate(input: CompileTemplateInput): CompiledTemplate {
  const issues: TemplateIssue[] = [];

  // Validate the Handlebars in the SOURCE first: a parse error reported against
  // MJML's 1,000-line output would be unreadable.
  const sourceAst = parseOrCollect(input.bodyMjml, "body", issues);
  const subjectAst = parseOrCollect(input.subject, "subject", issues);
  const preheaderAst = input.preheader ? parseOrCollect(input.preheader, "preheader", issues) : null;
  if (issues.length > 0) throw new TemplateCompileError(issues);

  for (const ast of [sourceAst, subjectAst, preheaderAst]) {
    if (ast && usesTripleStash(ast)) {
      issues.push({
        message:
          "Triple-stash {{{...}}} is not allowed: it disables HTML escaping, so spreadsheet data could inject markup. Use {{...}} (or {{nl2br ...}} for line breaks).",
      });
      break;
    }
  }
  if (issues.length > 0) throw new TemplateCompileError(issues);

  const result = mjml2html(wrapInMasterLayout(input.bodyMjml, { preheader: input.preheader }), {
    validationLevel: "strict",
    keepComments: false,
  });

  // validationLevel "strict" throws on invalid MJML; this covers anything the
  // library reports without throwing.
  for (const error of result.errors) issues.push({ message: error.message, line: error.line });

  // MJML silently discards text that sits between elements, which is exactly
  // where a bare {{#if}} around an element would be. Detect the loss instead of
  // shipping a template whose conditional content vanished.
  const blocksIn = countMatches(input.bodyMjml, BLOCK_OPEN);
  const layoutBlocks = countMatches(wrapInMasterLayout("", { preheader: input.preheader }), BLOCK_OPEN);
  const blocksOut = countMatches(result.html, BLOCK_OPEN) - layoutBlocks;
  if (blocksOut < blocksIn) {
    issues.push({
      message:
        `${blocksIn - blocksOut} Handlebars block(s) were dropped by MJML. A conditional around whole ` +
        "elements must be written with mj-raw: <mj-raw>{{#if x}}</mj-raw> ... <mj-raw>{{/if}}</mj-raw>.",
    });
  }
  if (issues.length > 0) throw new TemplateCompileError(issues);

  const compiledHtml = result.html.split(BRAND_COLOR_SENTINEL).join("{{brand_color}}");

  // The final HTML must still be a valid Handlebars program (MJML could, in
  // principle, split a {{ }} across an attribute boundary).
  const outputAst = parseOrCollect(compiledHtml, "compiled HTML", issues);
  if (!outputAst) throw new TemplateCompileError(issues);

  const system = new Set<string>(SYSTEM_VARIABLES);
  const variables = [
    ...new Set([...collectVariables(outputAst), ...collectVariables(subjectAst!)]),
  ]
    .filter((name) => !system.has(name))
    .sort();

  return { compiledHtml, subject: input.subject, variables };
}

function parseOrCollect(source: string, where: string, issues: TemplateIssue[]): hbs.AST.Program | null {
  try {
    return templateEngine.parse(source);
  } catch (err) {
    const message = err instanceof Error ? err.message.split("\n")[0] : String(err);
    const line = err instanceof Error ? Number(/line (\d+)/.exec(err.message)?.[1]) || undefined : undefined;
    issues.push({ message: `Handlebars syntax error in ${where}: ${message}`, line });
    return null;
  }
}

const countMatches = (text: string, pattern: RegExp): number => (text.match(pattern) ?? []).length;

type Node = hbs.AST.Node & Record<string, unknown>;

/** Depth-first walk over every node in a Handlebars AST. */
function walk(node: unknown, visit: (node: Node) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  const typed = node as Node;
  if (typeof typed.type !== "string") return;
  visit(typed);
  for (const key of ["body", "path", "params", "hash", "pairs", "value", "program", "inverse"]) {
    walk(typed[key], visit);
  }
}

function usesTripleStash(ast: hbs.AST.Program): boolean {
  let found = false;
  walk(ast, (node) => {
    if (node.type === "MustacheStatement" && (node as unknown as hbs.AST.MustacheStatement).escaped === false) {
      found = true;
    }
  });
  return found;
}

/**
 * Top-level variable names referenced by a template: `{{first_name}}`, the
 * arguments of helpers (`{{formatDate interview_date}}`) and block conditions
 * (`{{#if meet_url}}`). Helper names, `this` and `@data` references are
 * excluded. Inside {{#each}} the context changes, so item fields are reported
 * too; that over-reports slightly, which is the safe direction for a list of
 * "columns this template may use".
 */
export function collectVariables(ast: hbs.AST.Program): string[] {
  const names = new Set<string>();

  walk(ast, (node) => {
    if (node.type !== "PathExpression") return;
    const path = node as unknown as hbs.AST.PathExpression;
    if (path.data || path.parts.length === 0) return;
    const head = path.parts[0]!;
    if (head === "this" || HELPER_NAMES.has(head)) return;
    names.add(head);
  });

  return [...names];
}
