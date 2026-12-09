import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { SignJWT } from "jose";
import {
  MAX_UNSUBSCRIBE_TOKEN_LENGTH,
  createUnsubscribeToken,
  hashPassword,
  signAccessToken,
  verifyAccessToken,
  verifyPassword,
  verifyUnsubscribeToken,
} from "../../src/lib/tokens.js";
import { env } from "../../src/config/env.js";

const key = new TextEncoder().encode(env.JWT_SECRET);

describe("access tokens", () => {
  it("round-trips the subject and token version", async () => {
    const token = await signAccessToken({ sub: "user-1", tv: 7 });

    expect(await verifyAccessToken(token)).toEqual({ sub: "user-1", tv: 7 });
  });

  it("carries no role or track claims, so the database stays the only source of truth", async () => {
    const token = await signAccessToken({ sub: "user-1", tv: 0 });
    const [, payload] = token.split(".");
    const decoded = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"));

    expect(decoded.role).toBeUndefined();
    expect(decoded.trackIds).toBeUndefined();
    expect(decoded).toMatchObject({ sub: "user-1", tv: 0 });
  });

  it("rejects an expired token", async () => {
    const expired = await new SignJWT({ tv: 0 })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-1")
      .setIssuer("ecx-batch-email")
      .setAudience("ecx-dashboard")
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(key);

    expect(await verifyAccessToken(expired)).toBeNull();
  });

  it("rejects a token signed with a different secret", async () => {
    const foreign = await new SignJWT({ tv: 0 })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-1")
      .setIssuer("ecx-batch-email")
      .setAudience("ecx-dashboard")
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("a_completely_different_secret_32_chars"));

    expect(await verifyAccessToken(foreign)).toBeNull();
  });

  // The classic JWT confusion attack: a token asserting its own algorithm.
  // verifyAccessToken pins algorithms: ["HS256"].
  it("rejects an unsigned alg:none token", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ sub: "user-1", tv: 0, iss: "ecx-batch-email", aud: "ecx-dashboard" })
    ).toString("base64url");

    expect(await verifyAccessToken(`${header}.${payload}.`)).toBeNull();
  });

  it("rejects a token issued for a different audience", async () => {
    const other = await new SignJWT({ tv: 0 })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-1")
      .setIssuer("ecx-batch-email")
      .setAudience("some-other-app")
      .setExpirationTime("1h")
      .sign(key);

    expect(await verifyAccessToken(other)).toBeNull();
  });

  it("rejects garbage without throwing", async () => {
    expect(await verifyAccessToken("not-a-token")).toBeNull();
    expect(await verifyAccessToken("")).toBeNull();
  });
});

describe("unsubscribe tokens", () => {
  const CAMPAIGN = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
  const RECIPIENT = "0b9a8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d";
  const claims = { campaignId: CAMPAIGN, recipientId: RECIPIENT };

  /** A token whose signature is genuine for an arbitrary payload. */
  const signRaw = (raw: string): string => {
    const payload = Buffer.from(raw, "utf8").toString("base64url");
    const signature = createHmac("sha256", env.UNSUBSCRIBE_TOKEN_SECRET).update(payload).digest("base64url");
    return `${payload}.${signature}`;
  };

  it("round-trips both ids", () => {
    expect(verifyUnsubscribeToken(createUnsubscribeToken(claims))).toEqual(claims);
  });

  // Binding to both ids stops a token being replayed to unsubscribe someone
  // else, or the same person from a campaign they were never sent.
  it("produces a different token per recipient and per campaign", () => {
    const a = createUnsubscribeToken(claims);
    const b = createUnsubscribeToken({ ...claims, recipientId: "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f" });
    const c = createUnsubscribeToken({ ...claims, campaignId: "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a" });

    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("rejects a tampered payload", () => {
    const token = createUnsubscribeToken(claims);
    const [, signature] = token.split(".");
    const forged = Buffer.from(`${CAMPAIGN}:1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f`, "utf8").toString("base64url");

    expect(verifyUnsubscribeToken(`${forged}.${signature}`)).toBeNull();
  });

  it("rejects a tampered signature", () => {
    const [payload] = createUnsubscribeToken(claims).split(".");

    expect(verifyUnsubscribeToken(`${payload}.deadbeef`)).toBeNull();
  });

  it("rejects malformed input without throwing", () => {
    expect(verifyUnsubscribeToken("")).toBeNull();
    expect(verifyUnsubscribeToken("no-dot")).toBeNull();
    expect(verifyUnsubscribeToken(".")).toBeNull();
    expect(verifyUnsubscribeToken("a.b.c.d")).toBeNull();
  });

  it("rejects a token with an extra segment, even when the first two are genuine", () => {
    expect(verifyUnsubscribeToken(`${createUnsubscribeToken(claims)}.extra`)).toBeNull();
  });

  it("rejects an oversized token before doing any HMAC work", () => {
    expect(verifyUnsubscribeToken("a".repeat(MAX_UNSUBSCRIBE_TOKEN_LENGTH + 1))).toBeNull();
  });

  // The ids go straight into uuid columns; a non-UUID would surface as a
  // Postgres 22P02 (500) instead of a client error. Signed correctly, so the
  // signature check alone would let these through.
  it("rejects correctly signed payloads whose ids are not exactly two UUIDs", () => {
    expect(verifyUnsubscribeToken(signRaw("camp-1:rec-1"))).toBeNull();
    expect(verifyUnsubscribeToken(signRaw(`${CAMPAIGN}:not-a-uuid`))).toBeNull();
    expect(verifyUnsubscribeToken(signRaw(`${CAMPAIGN}:${RECIPIENT}:${RECIPIENT}`))).toBeNull();
    expect(verifyUnsubscribeToken(signRaw(CAMPAIGN))).toBeNull();
    expect(verifyUnsubscribeToken(signRaw(`${CAMPAIGN}:${RECIPIENT}`))).toEqual(claims);
  });

  // These links live in inboxes indefinitely; an expired unsubscribe link is a
  // compliance problem, so there is no exp claim to check.
  it("has no expiry component", () => {
    const token = createUnsubscribeToken(claims);

    expect(token.split(".")).toHaveLength(2);
    expect(verifyUnsubscribeToken(token)).toEqual(claims);
  });
});

describe("passwords", () => {
  it("verifies a correct password against its argon2 hash", async () => {
    const hash = await hashPassword("correct horse battery staple");

    expect(hash.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword(hash, "correct horse battery staple")).toBe(true);
  });

  it("rejects a wrong password", async () => {
    const hash = await hashPassword("correct horse battery staple");

    expect(await verifyPassword(hash, "Correct horse battery staple")).toBe(false);
  });

  // users.password_hash is nullable for external-IdP accounts. A null hash
  // must never authenticate anyone.
  it("never authenticates an account with no password hash", async () => {
    expect(await verifyPassword(null, "")).toBe(false);
    expect(await verifyPassword(null, "anything")).toBe(false);
  });

  it("returns false rather than throwing on a corrupt hash", async () => {
    expect(await verifyPassword("not-a-hash", "anything")).toBe(false);
  });
});
