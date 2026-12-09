import { sql, type AnyColumn, type SQL } from "drizzle-orm";
import { z } from "zod";
import { ValidationError } from "./errors.js";

/**
 * Opaque keyset-pagination cursors, shared by every list endpoint.
 *
 * Keyset rather than offset: rows keep arriving (webhooks, uploads), and an
 * offset page shifts under the reader, repeating or skipping rows.
 *
 * Cursors are base64url JSON, so their shape can change without an API change.
 * Decoding validates against a schema: a cursor this service did not mint is a
 * 400, never a query error.
 */

export function encodeCursor(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function decodeCursor<T>(raw: string, schema: z.ZodType<T>): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  const result = schema.safeParse(parsed);
  if (!result.success) throw invalidCursor();
  return result.data;
}

const invalidCursor = () => new ValidationError("Invalid pagination cursor", { param: "cursor" });

// ---------------------------------------------------------------------------
// Timestamp keys: ORDER BY <timestamptz> DESC, id DESC
// ---------------------------------------------------------------------------

/**
 * Postgres stores timestamptz to the MICROSECOND; a JS Date keeps only
 * milliseconds. A cursor that passed through a Date would point at .123 for a
 * row at .123456, and the next page's `(ts, id) < (cursor)` would silently skip
 * every row between .123000 and .123456. So the sort key is rendered in SQL as
 * a fixed-format UTC string, carried as that string, and compared in SQL only.
 */
const TIMESTAMP_FORMAT = `YYYY-MM-DD"T"HH24:MI:SS.US"Z"`;

/** Select this alongside the row; it becomes the cursor's `t`. */
export const timestampSortKey = (column: AnyColumn): SQL<string> =>
  sql<string>`to_char(${column} at time zone 'UTC', ${TIMESTAMP_FORMAT})`;

export const timestampCursorSchema = z
  .object({
    t: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
    id: z.string().uuid(),
  })
  .strict();

export type TimestampCursor = z.infer<typeof timestampCursorSchema>;

/** "Rows after the cursor" for a (column DESC, id DESC) ordering. */
export const beforeTimestampCursor = (column: AnyColumn, idColumn: AnyColumn, cursor: TimestampCursor): SQL =>
  sql`(${column}, ${idColumn}) < (${cursor.t}::timestamptz, ${cursor.id}::uuid)`;

// ---------------------------------------------------------------------------
// Integer keys: ORDER BY <integer> ASC, id ASC
// ---------------------------------------------------------------------------

/**
 * The id tie-break is deliberate: campaign_recipients.position is unique in
 * practice but not by constraint, and paging on a non-unique key alone skips
 * every row that shares the boundary value.
 */
export const positionCursorSchema = z
  .object({ p: z.number().int().nonnegative(), id: z.string().uuid() })
  .strict();

export type PositionCursor = z.infer<typeof positionCursorSchema>;

/** "Rows after the cursor" for a (column ASC, id ASC) ordering. */
export const afterPositionCursor = (column: AnyColumn, idColumn: AnyColumn, cursor: PositionCursor): SQL =>
  sql`(${column}, ${idColumn}) > (${cursor.p}::int, ${cursor.id}::uuid)`;
