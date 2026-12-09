import { Router, type ErrorRequestHandler, type Request, type RequestHandler, type Response } from "express";
import { asyncHandler } from "../../../lib/async-handler.js";
import { MAX_UNSUBSCRIBE_TOKEN_LENGTH, verifyUnsubscribeToken, type UnsubscribeClaims } from "../../../lib/tokens.js";
import type { Database } from "../../../services/campaigns/ports.js";
import { processUnsubscribe } from "../../../services/suppression/unsubscribe.js";

/**
 * Public one-click unsubscribe: /api/v1/unsubscribe?token=… (ROUTES.UNSUBSCRIBE).
 *
 * NO bearer auth (PRD v2 s9.5). The signed token is the only credential, and it
 * arrives in the query string because that is where List-Unsubscribe carries
 * it (DISPATCH_FLOW s3).
 *
 *   GET   renders a confirmation page with a single button. It NEVER writes.
 *         Corporate link scanners and mail prefetchers GET every URL in a
 *         message; unsubscribing on GET would silently opt out real people.
 *   POST  performs the unsubscribe. Reached two ways: RFC 8058 one-click from
 *         the mailbox provider (body `List-Unsubscribe=One-Click`, parsed by
 *         the app-level urlencoded parser and ignored), or the button above.
 *
 * POST answers 200 with the same page whether the address was newly
 * suppressed, already suppressed, or matched no recipient: idempotent, and no
 * oracle for which recipients exist. No redirects; one-click clients do not
 * follow them.
 *
 * No CSRF token: there are no cookies or ambient credentials to ride on; the
 * token in the URL is the whole authorisation.
 *
 * No rate limiter, deliberately. Gmail and Yahoo send one-click POSTs from
 * shared provider IPs, so a per-IP bucket would drop real unsubscribes. A
 * forged token fails the HMAC before any database access, and a genuine one is
 * idempotent.
 *
 * Errors render as HTML from this router's own handler: the reader is a person
 * in a browser, not the dashboard, so publicErrorHandler's JSON is wrong here.
 */

export interface UnsubscribeRouterOptions {
  db: Database;
}

export function createUnsubscribeRouter({ db }: UnsubscribeRouterOptions): Router {
  const router = Router();
  router.use(securityHeaders);

  router.get("/", (req, res) => {
    const token = readToken(req);
    if (!token || !verifyUnsubscribeToken(token)) {
      sendPage(res, 400, PAGES.invalid);
      return;
    }
    sendPage(res, 200, PAGES.confirm(token));
  });

  router.post(
    "/",
    asyncHandler(async (req, res) => {
      const token = readToken(req);
      const claims: UnsubscribeClaims | null = token ? verifyUnsubscribeToken(token) : null;
      if (!claims) {
        req.log.warn({ event: "unsubscribe.rejected" }, "Unsubscribe with an invalid or missing token");
        sendPage(res, 400, PAGES.invalid);
        return;
      }

      const log = req.log.child({ campaignId: claims.campaignId });
      await processUnsubscribe(db, claims, log);
      sendPage(res, 200, PAGES.done);
    })
  );

  router.use(htmlErrorHandler);
  return router;
}

/** The token from ?token=, or null. An array (?token=a&token=b) is not a token. */
function readToken(req: Request): string | null {
  const token = req.query.token;
  return typeof token === "string" && token.length > 0 && token.length <= MAX_UNSUBSCRIBE_TOKEN_LENGTH ? token : null;
}

// ---------------------------------------------------------------------------
// Response hardening
// ---------------------------------------------------------------------------

const securityHeaders: RequestHandler = (_req, res, next) => {
  // The token is a bearer credential in the URL: keep it out of caches,
  // out of Referer headers sent onward, and out of search indexes.
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("X-Content-Type-Options", "nosniff");
  // No scripts at all. The form may only post back here, and the page cannot
  // be framed (clickjacking the confirm button).
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
  );
  next();
};

const htmlErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  req.log.error({ err, event: "unsubscribe.failed" }, "Unsubscribe failed");
  sendPage(res, 500, PAGES.error);
};

// ---------------------------------------------------------------------------
// Pages. Static copy; the only interpolated value is the token, escaped.
// ---------------------------------------------------------------------------

interface Page {
  title: string;
  body: string;
}

function sendPage(res: Response, status: number, page: Page): void {
  res.status(status).type("html").send(layout(page));
}

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const PAGES = {
  confirm: (token: string): Page => ({
    title: "Unsubscribe from ECX emails",
    body: `
      <h1>Unsubscribe from ECX emails?</h1>
      <p>You will stop receiving emails from the Engineering Career Expo.</p>
      <form method="post" action="?token=${escapeHtml(encodeURIComponent(token))}">
        <button type="submit">Unsubscribe</button>
      </form>`,
  }),
  done: {
    title: "You are unsubscribed",
    body: `
      <h1>You are unsubscribed</h1>
      <p>You will not receive further emails from the Engineering Career Expo.</p>
      <p class="muted">An email that was already on its way may still arrive in the next few minutes.</p>`,
  },
  invalid: {
    title: "Link not recognised",
    body: `
      <h1>This unsubscribe link is invalid or incomplete</h1>
      <p>Copy the full link from the email into your browser, or reply to the email and ask to be removed.</p>`,
  },
  error: {
    title: "Something went wrong",
    body: `
      <h1>Something went wrong</h1>
      <p>We could not process your request. Please try again in a moment.</p>`,
  },
} satisfies Record<string, Page | ((token: string) => Page)>;

const layout = ({ title, body }: Page): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; line-height: 1.5;
         background: Canvas; color: CanvasText; }
  main { max-width: 32rem; margin: 15vh auto 0; padding: 0 16px; }
  h1 { font-size: 1.375rem; margin: 0 0 .75rem; }
  p { margin: 0 0 1rem; }
  .muted { opacity: .75; font-size: .9375rem; }
  button { font: inherit; font-weight: 600; padding: .625rem 1.25rem; border: 0; border-radius: 6px;
           background: #1d4ed8; color: #fff; cursor: pointer; }
  button:focus-visible { outline: 3px solid #93c5fd; outline-offset: 2px; }
</style>
</head>
<body>
<main>${body}
</main>
</body>
</html>`;
