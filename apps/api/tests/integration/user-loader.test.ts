import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadUserFromDb } from "../../src/api/middlewares/auth.js";
import { databaseAvailable, testSql } from "../helpers/db.js";

/**
 * Exercises the REAL Drizzle query behind every authenticated request.
 *
 * The rest of the auth suite injects a fake loader so authorization logic can
 * be tested in isolation — which is right, but it means this query would never
 * run. A renamed column or a bad join would pass every other test and fail on
 * the first real login.
 */
const available = await databaseAvailable();
const sql = testSql();

const TRACK_ID = "33333333-3333-4333-8333-333333333333";
const USER_ID = "44444444-4444-4444-8444-444444444444";

describe.skipIf(!available)("loadUserFromDb against real Postgres", () => {
  beforeAll(async () => {
    await sql`delete from users where id = ${USER_ID}`;
    await sql`
      insert into users (id, email, full_name, role, track_ids, token_version, is_active)
      values (${USER_ID}, 'loader@ecx.test', 'Loader Test', 'TRACK_LEAD', ${[TRACK_ID]}, 5, true)
    `;
  });

  afterAll(async () => {
    await sql`delete from users where id = ${USER_ID}`;
    await sql.end({ timeout: 5 }).catch(() => undefined);
  });

  it("maps every column the auth layer depends on", async () => {
    const user = await loadUserFromDb(USER_ID);

    expect(user).toEqual({
      id: USER_ID,
      email: "loader@ecx.test",
      fullName: "Loader Test",
      role: "TRACK_LEAD",
      trackIds: [TRACK_ID],
      tokenVersion: 5,
      isActive: true,
    });
  });

  it("reads track_ids back as a real array, not a Postgres array literal", async () => {
    const user = await loadUserFromDb(USER_ID);

    // A string like "{333...}" here would silently break every track-scope
    // check, since includes() on a string does substring matching.
    expect(Array.isArray(user?.trackIds)).toBe(true);
    expect(user?.trackIds).toContain(TRACK_ID);
  });

  it("returns null for an unknown id rather than throwing", async () => {
    expect(await loadUserFromDb("55555555-5555-4555-8555-555555555555")).toBeNull();
  });

  // requireAuth compares this against the token's tv claim, so the value has
  // to survive the round trip as a number.
  it("returns token_version as a number, which revocation compares strictly", async () => {
    const user = await loadUserFromDb(USER_ID);

    expect(user?.tokenVersion).toBe(5);
    expect(typeof user?.tokenVersion).toBe("number");
  });

  it("reflects a revocation written by someone else between requests", async () => {
    await sql`update users set token_version = 6 where id = ${USER_ID}`;

    expect((await loadUserFromDb(USER_ID))?.tokenVersion).toBe(6);

    await sql`update users set token_version = 5 where id = ${USER_ID}`;
  });

  it("reflects deactivation immediately, which is why the row is read per request", async () => {
    await sql`update users set is_active = false where id = ${USER_ID}`;

    expect((await loadUserFromDb(USER_ID))?.isActive).toBe(false);

    await sql`update users set is_active = true where id = ${USER_ID}`;
  });
});
