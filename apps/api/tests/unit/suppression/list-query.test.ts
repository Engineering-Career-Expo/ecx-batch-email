import { describe, expect, it } from "vitest";
import { ValidationError } from "../../../src/lib/errors.js";
import { decodeCursor, encodeCursor, escapeLike } from "../../../src/services/suppression/list-query.js";

const ID = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";

describe("suppression list cursor", () => {
  it("round-trips with all six fractional digits intact", () => {
    const cursor = { t: "2026-03-01T12:00:00.123456Z", id: ID };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it("is opaque to clients", () => {
    expect(encodeCursor({ t: "2026-03-01T12:00:00.123456Z", id: ID })).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  // Millisecond precision is exactly the bug the format exists to prevent.
  it.each([
    ["millisecond precision", { t: "2026-03-01T12:00:00.123Z", id: ID }],
    ["no fraction", { t: "2026-03-01T12:00:00Z", id: ID }],
    ["a non-UTC offset", { t: "2026-03-01T12:00:00.123456+01:00", id: ID }],
    ["a non-UUID id", { t: "2026-03-01T12:00:00.123456Z", id: "42" }],
    ["an extra key", { t: "2026-03-01T12:00:00.123456Z", id: ID, x: 1 }],
    ["a missing key", { t: "2026-03-01T12:00:00.123456Z" }],
  ])("rejects a cursor with %s", (_label, value) => {
    const raw = Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    expect(() => decodeCursor(raw)).toThrow(ValidationError);
  });

  it("rejects input that is not base64url JSON", () => {
    expect(() => decodeCursor("%%%")).toThrow(ValidationError);
    expect(() => decodeCursor(Buffer.from("not json").toString("base64url"))).toThrow(ValidationError);
    expect(() => decodeCursor(Buffer.from("null").toString("base64url"))).toThrow(ValidationError);
  });
});

describe("escapeLike", () => {
  it("escapes LIKE metacharacters and the escape character itself", () => {
    expect(escapeLike("a_b%c\\d")).toBe("a\\_b\\%c\\\\d");
  });

  it("leaves ordinary address characters alone", () => {
    expect(escapeLike("first.last+tag@ecx.com.ng")).toBe("first.last+tag@ecx.com.ng");
  });
});
