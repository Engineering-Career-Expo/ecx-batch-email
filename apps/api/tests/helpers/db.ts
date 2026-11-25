import postgres from "postgres";
import { env } from "../../src/config/env.js";

/**
 * Is the test database reachable?
 *
 * Checked once per file. Suites that need Postgres skip when it is not up,
 * with a loud warning rather than silence — a test that quietly stops running
 * is worse than one that fails, because nobody notices it stopped.
 *
 * CI must run with a Postgres service so these never skip there: when CI is
 * set (GitHub Actions sets CI=true) an unreachable database is an error, not
 * a skip, so a misconfigured service cannot produce a green run.
 */
export async function databaseAvailable(): Promise<boolean> {
  const sql = postgres(env.DATABASE_URL, { max: 1, connect_timeout: 3, onnotice: () => {} });
  try {
    await sql`select 1`;
    return true;
  } catch (err) {
    if (process.env.CI) {
      throw new Error(
        `CI: database-backed tests cannot reach ${env.DATABASE_URL.replace(/:[^:@]*@/, ":***@")}. ` +
          "Check the postgres service in .github/workflows/ci.yml matches tests/.env.test.",
        { cause: err }
      );
    }
    console.warn(
      `\n⚠️  Skipping database-backed tests: cannot reach ${env.DATABASE_URL.replace(/:[^:@]*@/, ":***@")}` +
        `\n   Start it with: docker compose up -d && npm --prefix apps/api run db:migrate\n`
    );
    return false;
  } finally {
    await sql.end({ timeout: 1 }).catch(() => undefined);
  }
}

/** Direct connection for seeding and teardown, bypassing the app's client. */
export const testSql = () => postgres(env.DATABASE_URL, { max: 1, onnotice: () => {} });
