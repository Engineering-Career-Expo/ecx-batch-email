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
  const rawBody = req.rawBody;
  if (!rawBody) {
    next(new Error("Raw body missing on a webhook route: express.raw is not mounted before this middleware"));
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
