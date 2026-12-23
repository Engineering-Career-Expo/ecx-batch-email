import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { decodeJwt } from "jose";
import type { Logger } from "pino";
import { users } from "../../db/schema.js";
import { UnauthorizedError } from "../../lib/errors.js";
import { hashPassword, signAccessToken, verifyPassword } from "../../lib/tokens.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import type { Queryable } from "../campaigns/ports.js";

/**
 * Dashboard sessions: login and logout (PRD v2 s9.5).
 *
 * A session is a signed bearer token carrying only the user id and
 * users.token_version (tokens.ts). There is no session table (DATABASE_SCHEMA
 * s4): logout increments token_version, which requireAuth compares on every
 * request, so every token the user holds stops working at once.
 */

export interface LoginInput {
  email: string;
  password: string;
}

export interface LoginResult {
  accessToken: string;
  tokenType: "Bearer";
  /** Seconds until the token expires, read from the signed token itself. */
  expiresIn: number;
  expiresAt: string;
  user: AuthenticatedUser;
}

/** The one failure every login problem collapses into. */
export const INVALID_CREDENTIALS = "Invalid email or password";

/**
 * A real argon2 hash of random bytes, created once per process. When the email
 * matches no usable account, the password is still verified against this, so
 * an unknown address takes as long to reject as a wrong password. Without it,
 * response timing alone would reveal which addresses have accounts.
 */
let dummyHash: Promise<string> | null = null;
const getDummyHash = (): Promise<string> => (dummyHash ??= hashPassword(randomBytes(32).toString("hex")));

type FailureReason = "UNKNOWN_EMAIL" | "NO_PASSWORD" | "WRONG_PASSWORD" | "INACTIVE";

/**
 * Verifies credentials and issues a token.
 *
 * Every failure — unknown address, account without a local password (external
 * IdP), wrong password, deactivated account — throws the same 401 with the same
 * message, after the same argon2 work. The precise reason is logged for
 * operators, never returned. The inactive check runs AFTER the password check,
 * so the response cannot be used to learn that an account exists but is
 * disabled.
 */
export async function login(q: Queryable, input: LoginInput, log: Logger): Promise<LoginResult> {
  const email = input.email.trim().toLowerCase();

  // lower() on both sides: DATABASE_SCHEMA s3.1 makes email unique on
  // lower(email), and an address inserted with different casing must still
  // match. The table holds a team's worth of rows, so this needs no index.
  const [user] = await q
    .select({
      id: users.id,
      email: users.email,
      fullName: users.fullName,
      role: users.role,
      trackIds: users.trackIds,
      passwordHash: users.passwordHash,
      tokenVersion: users.tokenVersion,
      isActive: users.isActive,
    })
    .from(users)
    .where(sql`lower(${users.email}) = ${email}`)
    .limit(1);

  const passwordOk = await verifyPassword(user?.passwordHash ?? (await getDummyHash()), input.password);

  const failure: FailureReason | null = !user
    ? "UNKNOWN_EMAIL"
    : !user.passwordHash
      ? "NO_PASSWORD"
      : !passwordOk
        ? "WRONG_PASSWORD"
        : !user.isActive
          ? "INACTIVE"
          : null;

  if (failure || !user) {
    log.warn({ event: "auth.login.failed", reason: failure, userId: user?.id ?? null }, "Login failed");
    throw new UnauthorizedError(INVALID_CREDENTIALS);
  }

  await q.update(users).set({ lastLoginAt: sql`now()` }).where(eq(users.id, user.id));

  const accessToken = await signAccessToken({ sub: user.id, tv: user.tokenVersion });
  // Expiry comes from the token just signed, so the response can never
  // disagree with what requireAuth will enforce.
  const { exp = 0, iat = 0 } = decodeJwt(accessToken);

  log.info({ event: "auth.login.succeeded", userId: user.id }, "Login succeeded");
  return {
    accessToken,
    tokenType: "Bearer",
    expiresIn: exp - iat,
    expiresAt: new Date(exp * 1000).toISOString(),
    user: { id: user.id, email: user.email, fullName: user.fullName, role: user.role, trackIds: user.trackIds },
  };
}

/**
 * Ends every session the user holds, on every device: there is no per-token
 * record to revoke one alone (DATABASE_SCHEMA s4). Idempotent in effect; a
 * second call simply bumps the version again.
 */
export async function logout(q: Queryable, userId: string, log: Logger): Promise<void> {
  await q
    .update(users)
    .set({ tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: sql`now()` })
    .where(eq(users.id, userId));
  log.info({ event: "auth.logout", userId }, "All sessions revoked");
}
