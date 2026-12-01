import { createHash, createHmac, randomUUID } from "node:crypto";

/**
 * Hand-built QStash-style JWT, mirroring tests/spikes/phase1-qstash-spike.ts.
 *
 * This exercises the SDK's verification RULES — what it accepts and rejects —
 * not that real QStash signs identically. The spike's tunnel test covers a real
 * QStash signature end to end against a live endpoint.
 */
export function signLikeQStash(opts: {
  signingKey: string;
  url: string;
  body: string;
  expiresInSec?: number;
  notBeforeOffsetSec?: number;
}): string {
  const { signingKey, url, body, expiresInSec = 300, notBeforeOffsetSec = -5 } = opts;
  const now = Math.floor(Date.now() / 1000);

  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iss: "Upstash",
      sub: url, // the URL the message was published to — the "invalid subject" check
      exp: now + expiresInSec,
      nbf: now + notBeforeOffsetSec,
      iat: now,
      jti: randomUUID(),
      body: createHash("sha256").update(body).digest("base64url"),
    })
  ).toString("base64url");

  const signature = createHmac("sha256", signingKey).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}
