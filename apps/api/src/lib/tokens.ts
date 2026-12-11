import { createHmac, timingSafeEqual } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { hash as argonHash, verify as argonVerify } from "@node-rs/argon2";
import { z } from "zod";
import { env } from "../config/env.js";

const uuidSchema = z.string().uuid();

const JWT_ALG = "HS256";
const jwtKey = new TextEncoder().encode(env.JWT_SECRET);

/**
 * Dashboard bearer tokens.
 *
 * The claims are deliberately minimal: `sub` (user id) and `tv`
 * (users.token_version). Role and track scope are NOT in the token — they are
 * read from the users row on every request, so a role change or a deactivation
 * takes effect immediately instead of waiting out the 8h TTL. Putting them in
 * the token would create a second source of truth that silently disagrees with
 * the database.
 *
 * There is no api_tokens table by design (DATABASE_SCHEMA.md s4): revocation is
 * incrementing users.token_version, which invalidates every token at once.
 */
export interface AccessTokenClaims {
  sub: string;
  tv: number;
}

export async function signAccessToken(claims: AccessTokenClaims): Promise<string> {
  return new SignJWT({ tv: claims.tv })
    .setProtectedHeader({ alg: JWT_ALG })
    .setSubject(claims.sub)
    .setIssuedAt()
    .setIssuer("ecx-batch-email")
    .setAudience("ecx-dashboard")
    .setExpirationTime(env.JWT_TTL)
    .sign(jwtKey);
}

/** Returns the claims, or null for any invalid, expired or malformed token. */
export async function verifyAccessToken(token: string): Promise<AccessTokenClaims | null> {
  try {
    const { payload } = await jwtVerify(token, jwtKey, {
      // Pin the algorithm: without this a token could assert its own, which is
      // the classic JWT confusion attack.
      algorithms: [JWT_ALG],
      issuer: "ecx-batch-email",
      audience: "ecx-dashboard",
    });

    if (typeof payload.sub !== "string" || typeof payload.tv !== "number") return null;
    return { sub: payload.sub, tv: payload.tv };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------

/** argon2id — the library's default algorithm, and the current OWASP choice. */
export const hashPassword = (plain: string): Promise<string> => argonHash(plain);

export async function verifyPassword(storedHash: string | null, plain: string): Promise<boolean> {
  // users.password_hash is nullable (external IdP accounts). Never treat a
  // missing hash as a match.
  if (!storedHash) return false;
  try {
    return await argonVerify(storedHash, plain);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// One-click unsubscribe tokens
// ---------------------------------------------------------------------------

/**
 * Stateless HMAC, not a JWT and not a database row.
 *
 * DATABASE_SCHEMA.md s1 is explicit that unsubscribe tokens are stateless, and
 * DISPATCH_FLOW.md s3 puts the token in a query parameter:
 *   List-Unsubscribe: <https://.../api/v1/unsubscribe?token=...>
 *   List-Unsubscribe-Post: List-Unsubscribe=One-Click
 *
 * These links live in inboxes forever, so the token has NO expiry: an expired
 * unsubscribe link is both a bad experience and a compliance problem. The only
 * revocation is rotating UNSUBSCRIBE_TOKEN_SECRET.
 */
export interface UnsubscribeClaims {
  campaignId: string;
  recipientId: string;
}

const unsubscribeSignature = (payload: string): string =>
  createHmac("sha256", env.UNSUBSCRIBE_TOKEN_SECRET).update(payload).digest("base64url");

export function createUnsubscribeToken(claims: UnsubscribeClaims): string {
  // Bound to BOTH ids so a token cannot be replayed to unsubscribe a different
  // recipient, or the same person from a campaign they were never sent.
  const payload = Buffer.from(`${claims.campaignId}:${claims.recipientId}`, "utf8").toString("base64url");
  return `${payload}.${unsubscribeSignature(payload)}`;
}

/** Links are a few hundred bytes; anything far longer is not ours. Bounds the HMAC work. */
export const MAX_UNSUBSCRIBE_TOKEN_LENGTH = 512;

const isUuid = (value: string | undefined): value is string => uuidSchema.safeParse(value).success;

/**
 * Returns the claims, or null for anything that is not exactly a token this
 * service minted: wrong shape, bad signature, or ids that are not UUIDs.
 *
 * The UUID check runs AFTER the signature, so it never helps a forger, and it
 * matters even for genuine-looking input: the ids go straight into queries, and
 * Postgres rejects a malformed uuid literal (22P02) as a 500, not a 400.
 */
export function verifyUnsubscribeToken(token: string): UnsubscribeClaims | null {
  if (token.length > MAX_UNSUBSCRIBE_TOKEN_LENGTH) return null;

  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, signature] = parts as [string, string];
  if (!payload || !signature) return null;

  const expected = Buffer.from(unsubscribeSignature(payload), "utf8");
  const received = Buffer.from(signature, "utf8");

  // timingSafeEqual throws on a length mismatch, so compare lengths first —
  // and never short-circuit on content, which would leak the signature a byte
  // at a time to a caller timing the responses.
  if (expected.length !== received.length) return null;
  if (!timingSafeEqual(expected, received)) return null;

  const ids = Buffer.from(payload, "base64url").toString("utf8").split(":");
  if (ids.length !== 2) return null;
  const [campaignId, recipientId] = ids;
  if (!isUuid(campaignId) || !isUuid(recipientId)) return null;

  return { campaignId, recipientId };
}
