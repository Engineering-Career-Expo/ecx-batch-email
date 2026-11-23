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

/** True for the parameters QStash adds and then strips before delivery. */
const isUpstashParam = (pair: string): boolean => {
  const eq = pair.indexOf("=");
  const key = eq === -1 ? pair : pair.slice(0, eq);
  return key.toLowerCase().startsWith("upstash-");
};

/**
 * Rebuilds the exact URL QStash signed.
 *
 * Per the SDK: "url must equal the URL the message was published to, query
 * string included (QStash drops upstash-* query parameters). Do not pass
 * request.url: behind a proxy, or when the server binds 0.0.0.0, it differs
 * from the published URL and verify throws 'invalid subject'."
 *
 * So it is built from the configured public origin — the same APP_BASE_URL the
 * publisher uses, validated as a URL in config/env.ts and defaulted there, so
 * it is never empty here — plus the original path AND query. The Host header is
 * never consulted: it is attacker-controlled and wrong behind a proxy.
 *
 * The surviving query parameters are copied through BYTE FOR BYTE. Re-encoding
 * them (URLSearchParams round-tripping, say) rewrites %20 as +, normalises
 * other escapes, and changes nothing a human would notice — but QStash signed
 * the original characters, so every such delivery would fail verification.
 */
export function buildVerificationUrl(req: Request): string {
  const [path = "", rawQuery] = req.originalUrl.split("?");
  const base = `${env.APP_BASE_URL}${path}`;
  if (!rawQuery) return base;

  const kept = rawQuery.split("&").filter((pair) => !isUpstashParam(pair));

  // Only upstash-* parameters were present: the signed URL had no query at all,
  // so a dangling "?" here would be one character of drift and a 401.
  return kept.some((pair) => pair !== "") ? `${base}?${kept.join("&")}` : base;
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
  //
  // express.raw({ type: "*/*" }) still parses nothing when a request carries no
  // body or no Content-Type, so a caller can reach this with rawBody unset.
  // That is a 401, not a 500: a real QStash delivery always has a signed body,
  // and QStash retries a 500, so reporting one would turn junk traffic into
  // repeat traffic. (A genuinely missing express.raw mount shows up as every
  // delivery failing, with this message in the log line below.)
  const rawBody = req.rawBody;
  if (!rawBody) {
    req.log.warn(
      { messageId: req.header("upstash-message-id"), contentType: req.header("content-type") },
      "Rejected a signed request with no raw body on an internal job route"
    );
    next(new SignatureRejectedError("Request carried a signature but no raw body"));
    return;
  }

  const url = buildVerificationUrl(req);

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
