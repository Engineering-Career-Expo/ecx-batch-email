import type { RequestHandler } from "express";
import { Webhook } from "svix";
import { env } from "../../config/env.js";
import { WebhookSignatureError } from "../../lib/errors.js";

/**
 * Verifies Svix signatures on Resend delivery webhooks.
 *
 * Like the internal job routes, this endpoint is public and unauthenticated by
 * design (PRD v2 s9.5 exempts it from bearer auth) — the signature is the only
 * access control. Without it, anyone could POST a fabricated `email.bounced`
 * event and get a real address added to the suppression list.
 *
 * The SDK enforces its own timestamp tolerance (~5 minutes), so there is no
 * custom replay window here. Duplicate suppression belongs at the
 * webhook_events ledger, which is idempotent on svix-id — not at this layer,
 * because Svix legitimately redelivers the same event.
 */
const webhook = new Webhook(env.RESEND_WEBHOOK_SECRET);

const REQUIRED_HEADERS = ["svix-id", "svix-timestamp", "svix-signature"] as const;

export const svixVerifyMiddleware: RequestHandler = (req, _res, next) => {
  const headers: Record<string, string> = {};
  const missing: string[] = [];

  for (const name of REQUIRED_HEADERS) {
    const value = req.header(name);
    if (!value) missing.push(name);
    else headers[name] = value;
  }

  if (missing.length > 0) {
    next(new WebhookSignatureError("Missing Svix signature headers", { missing }));
    return;
  }

  // express.raw() on this prefix leaves the untouched bytes here. Verifying a
  // re-serialized body would hash different bytes and fail every time.
  //
  // express.raw({ type: "*/*" }) parses nothing when a request carries no body
  // or no Content-Type, so a caller can reach this with rawBody unset. Treated
  // as a rejected signature (400), not a 500: an empty payload cannot be
  // verified on a redelivery either, and Svix redelivers on 5xx.
  const rawBody = req.rawBody;
  if (!rawBody) {
    req.log.warn(
      { svixId: headers["svix-id"], contentType: req.header("content-type") },
      "Rejected a webhook that carried Svix headers but no raw body"
    );
    next(new WebhookSignatureError("Request carried Svix headers but no raw body"));
    return;
  }

  try {
    // verify() returns the parsed payload and throws on any failure.
    const payload = webhook.verify(rawBody, headers);
    // Hand the route a parsed body; express.json() was skipped for this prefix.
    req.body = payload;
    next();
  } catch (err) {
    req.log.warn({ err, svixId: headers["svix-id"] }, "Rejected a webhook with an invalid Svix signature");
    next(new WebhookSignatureError());
  }
};
