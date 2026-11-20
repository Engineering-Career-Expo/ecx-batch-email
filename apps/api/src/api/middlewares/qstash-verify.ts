import type { Request, RequestHandler } from "express";
import { Receiver } from "@upstash/qstash";
import { env, isProduction } from "../../config/env.js";
import { SignatureRejectedError } from "../../lib/errors.js";

/**
 * Verifies the `Upstash-Signature` on /internal/jobs/* requests.
 *
 * These routes are internet-reachable by design (PRD v2 s9.2): QStash must be
 * able to call them, so there is no network boundary to hide behind. The
 * signature IS the access control.
 *
 * The SDK tries the current signing key, then the next one, which is what makes
 * zero-downtime key rotation possible — proven in tests/spikes/phase1-qstash-spike.ts.
 */
const receiver = new Receiver({
  currentSigningKey: env.QSTASH_CURRENT_SIGNING_KEY,
  nextSigningKey: env.QSTASH_NEXT_SIGNING_KEY,
  // When devMode is undefined the SDK honours QSTASH_DEV and will accept the
  // local dev server's public keys instead of ours. Pin it off in production so
  // a stray env var cannot weaken verification there.
  devMode: isProduction ? false : undefined,
});

/**
 * Rebuilds the exact URL QStash signed.
 *
 * Per the SDK: "url must equal the URL the message was published to, query
 * string included (QStash drops upstash-* query parameters). Do not pass
 * request.url: behind a proxy, or when the server binds 0.0.0.0, it differs
 * from the published URL and verify throws 'invalid subject'."
 *
 * So it is built from the configured public origin — the same APP_BASE_URL the
 * publisher uses — plus the original path AND query. The Host header is never
 * consulted: it is attacker-controlled and wrong behind a proxy.
 */
export function buildVerificationUrl(req: Request): string {
  const [path = "", rawQuery] = req.originalUrl.split("?");
  if (!rawQuery) return `${env.APP_BASE_URL}${path}`;

  // QStash strips its own upstash-* parameters before delivery, so they were
  // not part of what it signed.
  const params = new URLSearchParams(rawQuery);
  for (const key of [...params.keys()]) {
    if (key.toLowerCase().startsWith("upstash-")) params.delete(key);
  }

  const query = params.toString();
  return query ? `${env.APP_BASE_URL}${path}?${query}` : `${env.APP_BASE_URL}${path}`;
}

export const qstashVerifyMiddleware: RequestHandler = (req, _res, next) => {
  const signature = req.header("upstash-signature");

  if (!signature) {
    next(new SignatureRejectedError("Missing Upstash-Signature header"));
    return;
  }

  // express.raw() on this prefix leaves the untouched bytes here. Verifying a
  // re-serialized JSON body would compare different bytes (key order,
  // whitespace) and fail for every legitimate delivery.
  const rawBody = req.rawBody;
  if (!rawBody) {
    next(new Error("Raw body missing on an internal job route: express.raw is not mounted before this middleware"));
    return;
  }

  const url = buildVerificationUrl(req);
  if (!url || url.endsWith("undefined")) {
    // Passing url: undefined would SKIP the URL check entirely, accepting a
    // signature issued for any other endpoint on the account. Never do that.
    next(new Error("Could not build a verification URL; check APP_BASE_URL"));
    return;
  }

  receiver
    .verify({
      signature,
      body: rawBody.toString("utf8"),
      url,
      // Defaults to 0. Serverless clocks drift, and the signature token carries
      // nbf/exp, so a strict comparison rejects otherwise valid deliveries.
      clockTolerance: 5,
      upstashRegion: req.header("upstash-region"),
    })
    // verify() resolves true or throws; it never returns false.
    .then(() => next())
    .catch((err: unknown) => {
      req.log.warn(
        { err, url, messageId: req.header("upstash-message-id") },
        "Rejected an unsigned or invalid request to an internal job route"
      );
      next(new SignatureRejectedError());
    });
};
