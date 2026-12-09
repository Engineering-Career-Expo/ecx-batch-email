import { DISPATCH_STATUS_CODES } from "../config/constants.js";

/**
 * Two error taxonomies, deliberately separate.
 *
 *   PublicError  ordinary HTTP semantics. A human or the dashboard reads the
 *                status. Valid on /api/v1/* and on the webhook receiver.
 *
 *   JobError     the QStash delivery contract. A MACHINE reads the status and
 *                decides whether to redeliver the message. Only meaningful on
 *                /internal/jobs/*, where QStash is the caller.
 *
 * They are separate types because each route class gets its own error handler
 * that speaks only its own taxonomy. A JobError reaching a public route is a
 * programming mistake, and the public handler treats it as one — it does not
 * translate it, because 489 is an Upstash convention that means nothing to a
 * browser.
 *
 * TypeScript has no checked exceptions, so this cannot be enforced by the
 * compiler at the throw site. The separation is enforced structurally instead:
 * the handler that would turn a JobError into a QStash response is only
 * mounted on the internal router.
 */

export type ErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VALIDATION_FAILED"
  | "CONFLICT"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "MALFORMED_BODY"
  | "RATE_LIMITED"
  | "LEASE_HELD"
  | "PROVIDER_UNAVAILABLE"
  | "NON_RETRYABLE"
  | "INTERNAL_ERROR";

export interface AppErrorOptions {
  status: number;
  code: ErrorCode;
  message: string;
  details?: unknown;
  /** Extra response headers, e.g. Retry-After. */
  headers?: Record<string, string>;
  /** False for 4xx we anticipate: logged at warn rather than error. */
  expected?: boolean;
  cause?: unknown;
}

export abstract class AppError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details?: unknown;
  readonly headers?: Record<string, string>;
  readonly expected: boolean;

  protected constructor(opts: AppErrorOptions) {
    super(opts.message, { cause: opts.cause });
    this.name = new.target.name;
    this.status = opts.status;
    this.code = opts.code;
    this.details = opts.details;
    this.headers = opts.headers;
    this.expected = opts.expected ?? opts.status < 500;
    Error.captureStackTrace?.(this, new.target);
  }
}

// ---------------------------------------------------------------------------
// Public control plane. Safe to throw from any route.
// ---------------------------------------------------------------------------

export class PublicError extends AppError {
  constructor(opts: AppErrorOptions) {
    super(opts);
  }
}

export class UnauthorizedError extends PublicError {
  constructor(message = "Authentication required", details?: unknown) {
    super({ status: 401, code: "UNAUTHORIZED", message, details });
  }
}

export class ForbiddenError extends PublicError {
  constructor(message = "You do not have access to this resource", details?: unknown) {
    super({ status: 403, code: "FORBIDDEN", message, details });
  }
}

export class NotFoundError extends PublicError {
  constructor(message = "Resource not found") {
    super({ status: 404, code: "NOT_FOUND", message });
  }
}

export class ValidationError extends PublicError {
  constructor(message = "Request validation failed", details?: unknown) {
    super({ status: 400, code: "VALIDATION_FAILED", message, details });
  }
}

export class ConflictError extends PublicError {
  constructor(message = "Conflicting state", details?: unknown) {
    super({ status: 409, code: "CONFLICT", message, details });
  }
}

export class MalformedBodyError extends PublicError {
  constructor(message = "Request body could not be parsed", details?: unknown) {
    super({ status: 400, code: "MALFORMED_BODY", message, details });
  }
}

export class PayloadTooLargeError extends PublicError {
  constructor(message = "Request body exceeds the allowed size", details?: unknown) {
    super({ status: 413, code: "PAYLOAD_TOO_LARGE", message, details });
  }
}

export class UnsupportedMediaTypeError extends PublicError {
  constructor(message = "Unsupported file type", details?: unknown) {
    super({ status: 415, code: "UNSUPPORTED_MEDIA_TYPE", message, details });
  }
}

export class RateLimitedError extends PublicError {
  constructor(retryAfterSeconds: number, message = "Too many requests") {
    super({
      status: DISPATCH_STATUS_CODES.RATE_LIMITED,
      code: "RATE_LIMITED",
      message,
      headers: { "Retry-After": String(retryAfterSeconds) },
    });
  }
}

// ---------------------------------------------------------------------------
// QStash delivery contract. Throw ONLY from /internal/jobs/* handlers.
// Contract: docs/DISPATCH_FLOW.md section 3 step 10.
// ---------------------------------------------------------------------------

export class JobError extends AppError {
  constructor(opts: AppErrorOptions) {
    super(opts);
  }
}

/**
 * Another invocation holds the chunk lease. Retryable: QStash honours
 * Retry-After, and the retry finds the chunk already SENT and short-circuits.
 */
export class LeaseHeldError extends JobError {
  constructor(retryAfterSeconds: number, message = "Chunk lease is held by another invocation") {
    super({
      status: DISPATCH_STATUS_CODES.CONCURRENT_LEASE_HELD,
      code: "LEASE_HELD",
      message,
      headers: { "Retry-After": String(retryAfterSeconds) },
      expected: true,
    });
  }
}

/** Network error or Resend 5xx. Retryable with QStash's exponential backoff. */
export class ProviderUnavailableError extends JobError {
  constructor(message = "Email provider unavailable", details?: unknown) {
    super({
      status: DISPATCH_STATUS_CODES.PROVIDER_UNAVAILABLE,
      code: "PROVIDER_UNAVAILABLE",
      message,
      details,
      expected: true,
    });
  }
}

/**
 * Permanently non-retryable. Throw ONLY where a retry provably cannot help:
 * a Resend 409 idempotency conflict, or a bisection that exhausted its budget.
 *
 * An unknown exception must NEVER become this. At a generic catch site a
 * transient failure is indistinguishable from a permanent one, so unknown
 * failures stay retryable (500) and are bounded by QStash's retry cap and the
 * failure callback.
 */
export class NonRetryableError extends JobError {
  constructor(message: string, details?: unknown) {
    super({
      status: DISPATCH_STATUS_CODES.NON_RETRYABLE,
      code: "NON_RETRYABLE",
      message,
      details,
      expected: false,
    });
  }
}

export const isAppError = (err: unknown): err is AppError => err instanceof AppError;
export const isPublicError = (err: unknown): err is PublicError => err instanceof PublicError;
export const isJobError = (err: unknown): err is JobError => err instanceof JobError;

/**
 * QStash signature verification failed, or no signature was supplied.
 *
 * 401 per DISPATCH_FLOW.md section 3 step 1. QStash will retry a 401, which is
 * deliberate: a rejection during a signing-key rotation can succeed on the
 * retry. A forged request is not from QStash, so its retries are irrelevant.
 */
export class SignatureRejectedError extends JobError {
  constructor(message = "Invalid or missing Upstash signature", details?: unknown) {
    super({ status: 401, code: "UNAUTHORIZED", message, details, expected: true });
  }
}

/**
 * Svix signature verification failed, or the headers were absent.
 *
 * 400, per DISPATCH_FLOW.md section 8. Svix redelivers on 5xx and treats 4xx
 * as "do not redeliver", which is right here: an unverifiable payload will not
 * become verifiable on a second attempt.
 */
export class WebhookSignatureError extends PublicError {
  constructor(message = "Invalid or missing Svix signature", details?: unknown) {
    super({ status: 400, code: "VALIDATION_FAILED", message, details, expected: true });
  }
}
