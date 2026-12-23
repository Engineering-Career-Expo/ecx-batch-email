import { z } from "zod";
import { ValidationError } from "../../lib/errors.js";

/**
 * Pure helpers for the suppression list query: the keyset cursor and LIKE
 * escaping. No database, no env, so they are unit-testable on their own.
 */

// ---------------------------------------------------------------------------
// Keyset cursor
// ---------------------------------------------------------------------------

/**
 * The SQL that renders created_at as the cursor's sort key. Fixed format, UTC,
 * independent of the session's DateStyle and TimeZone.
 *
 * Six fractional digits on purpose. Postgres stores timestamptz to the
 * microsecond; a JS Date keeps only milliseconds. A cursor that passed through
 * a Date would point at .123 for a row at .123456, and the next page's
 * `(created_at, id) < (cursor)` would skip every row between .123000 and
 * .123456 — silently, with no error and no duplicate to notice. The sort key
 * therefore travels as this string and is compared in SQL only.
 */
export const SORT_KEY_FORMAT = `YYYY-MM-DD"T"HH24:MI:SS.US"Z"`;

const SORT_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export interface ListCursor {
  /** created_at at full microsecond precision, in SORT_KEY_FORMAT. */
  t: string;
  id: string;
}

const cursorSchema = z
  .object({
    t: z.string().regex(SORT_KEY_PATTERN),
    id: z.string().uuid(),
  })
  .strict();

/** Opaque to clients: base64url JSON, so its shape can change without an API change. */
export function encodeCursor(cursor: ListCursor): string {
  return Buffer.from(JSON.stringify({ t: cursor.t, id: cursor.id }), "utf8").toString("base64url");
}

/** Throws ValidationError (400) for anything this service did not produce. */
export function decodeCursor(raw: string): ListCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  const result = cursorSchema.safeParse(parsed);
  if (!result.success) throw invalidCursor();
  return result.data;
}

const invalidCursor = () => new ValidationError("Invalid pagination cursor", { param: "cursor" });

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/**
 * Escapes LIKE metacharacters so user input matches literally: a search for
 * "a_b" must not match "axb", and "%" must not match everything. Backslash is
 * Postgres's default LIKE escape character, so no ESCAPE clause is needed.
 */
export function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}
