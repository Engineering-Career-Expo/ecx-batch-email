import Handlebars from "handlebars";

/**
 * Handlebars instance and helpers for ECX templates.
 *
 * An isolated instance (Handlebars.create) so helpers registered here can never
 * collide with, or be overridden by, anything else that imports Handlebars.
 *
 * Escaping: `{{var}}` HTML-escapes, and every helper below returns plain strings
 * that Handlebars escapes in turn. The only helper that returns a SafeString is
 * nl2br, and it escapes its input itself before adding <br>. Triple-stash
 * `{{{var}}}` is rejected at compile time (see compiler.ts), so merge data from
 * a spreadsheet can never inject markup.
 */

/** ECX runs on Lagos time; interview times are communicated in WAT. */
export const ECX_TIME_ZONE = "Africa/Lagos";

type DateFormat = "short" | "long" | "time" | "datetime";

const DATE_FORMATS: Record<DateFormat, Intl.DateTimeFormatOptions> = {
  // 12 Nov 2026
  short: { day: "numeric", month: "short", year: "numeric" },
  // Thursday, 12 November 2026
  long: { weekday: "long", day: "numeric", month: "long", year: "numeric" },
  // 2:30 pm
  time: { hour: "numeric", minute: "2-digit", hour12: true },
  // Thursday, 12 November 2026, 2:30 pm
  datetime: { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true },
};

const isHelperOptions = (value: unknown): value is Handlebars.HelperOptions =>
  typeof value === "object" && value !== null && "hash" in value && "data" in value;

const isBlank = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === "string" && value.trim() === "");

/**
 * {{formatDate value "long"}}. Formats in Lagos time; "time" and "datetime"
 * append " WAT" so recipients outside Nigeria are never left guessing.
 * An unparseable value is returned as written rather than blanked, so a typo in
 * a spreadsheet shows up in the email instead of silently disappearing.
 */
export function formatDate(value: unknown, formatArg?: unknown): string {
  if (isBlank(value)) return "";
  const format: DateFormat =
    typeof formatArg === "string" && formatArg in DATE_FORMATS ? (formatArg as DateFormat) : "long";

  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);

  const text = new Intl.DateTimeFormat("en-GB", { ...DATE_FORMATS[format], timeZone: ECX_TIME_ZONE }).format(date);
  return format === "time" || format === "datetime" ? `${text} WAT` : text;
}

/** {{capitalize value}}: first character upper-cased, the rest untouched. */
export function capitalize(value: unknown): string {
  if (isBlank(value)) return "";
  const text = String(value);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** {{default value "fallback"}}: the fallback when value is missing or blank. */
export function defaultValue(value: unknown, fallback: unknown): unknown {
  if (isHelperOptions(fallback)) return isBlank(value) ? "" : value;
  return isBlank(value) ? fallback : value;
}

/** {{#ifEquals a b}}...{{else}}...{{/ifEquals}}, compared as strings. */
export function ifEquals(this: unknown, a: unknown, b: unknown, options: Handlebars.HelperOptions): string {
  return String(a ?? "") === String(b ?? "") ? options.fn(this) : options.inverse(this);
}

/**
 * {{nl2br value}}: escapes, then turns line breaks into <br>. For free-text
 * bodies typed by a chairperson (general-announcement), where paragraphs would
 * otherwise collapse into one line.
 */
export function nl2br(value: unknown): Handlebars.SafeString {
  if (isBlank(value)) return new Handlebars.SafeString("");
  const escaped = Handlebars.Utils.escapeExpression(String(value));
  return new Handlebars.SafeString(escaped.replace(/\r\n|\r|\n/g, "<br>\n"));
}

/** Names the variable extractor must not mistake for template variables. */
export const HELPER_NAMES = new Set([
  "formatDate",
  "capitalize",
  "default",
  "ifEquals",
  "nl2br",
  // Handlebars built-ins.
  "if",
  "unless",
  "each",
  "with",
  "lookup",
  "log",
]);

export function createTemplateEngine(): typeof Handlebars {
  const engine = Handlebars.create();
  engine.registerHelper("formatDate", formatDate);
  engine.registerHelper("capitalize", capitalize);
  engine.registerHelper("default", defaultValue);
  engine.registerHelper("ifEquals", ifEquals);
  engine.registerHelper("nl2br", nl2br);
  return engine;
}

/** Shared instance. Helpers are pure, so one instance serves every render. */
export const templateEngine = createTemplateEngine();
