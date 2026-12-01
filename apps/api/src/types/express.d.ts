import type { Logger } from "pino";
import type { AuthenticatedUser } from "./auth.js";

declare global {
  namespace Express {
    interface Request {
      /**
       * Set by requireAuth on bearer-protected routes. Absent on the three
       * unauthenticated route classes (internal jobs, webhooks, unsubscribe).
       */
      user?: AuthenticatedUser;

      /**
       * Exact bytes as received, populated by express.raw() on the two
       * signature-verified route classes. Signature verification MUST use this
       * and never a re-serialized JSON body.
       */
      rawBody?: Buffer;

      /** Request-scoped logger carrying requestId and any correlation IDs. */
      log: Logger;

      /** Correlation ID echoed in error responses and every log line. */
      requestId: string;
    }
  }
}

export {};
