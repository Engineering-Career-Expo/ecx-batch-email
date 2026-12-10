import { RESEND_LIMITS } from "../../config/constants.js";
import type { RawBatchResponse, ResendClient } from "./resend-client.js";
import type { BatchEmailSender, BatchSendResult, ResendBatchEmailItem } from "./types.js";

/**
 * ecx/{campaignId}/chunk-{chunkId} for a chunk, and for a bisection sub-batch
 * ecx/{campaignId}/chunk-{chunkId}-b{depth}-{path}, where path is the L/R route
 * from the root ("LR" = right half of the left half). Every node in the
 * bisection tree gets its own key, so two different payloads never share one.
 */
export function chunkIdempotencyKey(
  campaignId: string,
  chunkId: string,
  bisectPath = "",
): string {
  if (!/^[LR]*$/.test(bisectPath)) {
    throw new RangeError(
      `Bisection path must contain only L and R; got "${bisectPath}"`,
    );
  }
  const base = `ecx/${campaignId}/chunk-${chunkId}`;
  return bisectPath === ""
    ? base
    : `${base}-b${bisectPath.length}-${bisectPath}`;
}

/** Caller errors. Shared with the mock so both enforce the same contract. */
export function assertSendable(
  emails: readonly ResendBatchEmailItem[],
  idempotencyKey: string,
): void {
  if (emails.length === 0 || emails.length > RESEND_LIMITS.MAX_BATCH_SIZE) {
    throw new RangeError(
      `A batch must hold 1 to ${RESEND_LIMITS.MAX_BATCH_SIZE} emails, got ${emails.length}`,
    );
  }
  if (
    idempotencyKey.length === 0 ||
    idempotencyKey.length > RESEND_LIMITS.MAX_IDEMPOTENCY_KEY_LENGTH
  ) {
    throw new RangeError(
      `Idempotency key must be 1 to ${RESEND_LIMITS.MAX_IDEMPOTENCY_KEY_LENGTH} characters; got ${idempotencyKey.length}`,
    );
  }
}

export function createResendBatchSender(
  client: ResendClient,
): BatchEmailSender {
  return {
    async sendBatch(emails, idempotencyKey) {
      assertSendable(emails, idempotencyKey);
      const raw = await client.postBatch(
        emails.map(toApiEmail),
        idempotencyKey,
      );
      return classifyBatchResponse(raw, emails.length);
    },
  };
}

/** renderChunk's camelCase item -> the REST API's field names. */
export function toApiEmail(item: ResendBatchEmailItem) {
  return {
    from: item.from,
    to: item.to,
    subject: item.subject,
    html: item.html,
    text: item.text,
    ...(item.replyTo ? { reply_to: item.replyTo } : {}),
    headers: item.headers,
    tags: item.tags,
  };
}

export function classifyBatchResponse(
  raw: RawBatchResponse,
  expectedCount: number,
): BatchSendResult {
  if (raw.transport !== "http") {
    const what =
      raw.transport === "timeout"
        ? "did not respond in time"
        : "could not be reached";
    return {
      kind: "unavailable",
      status: null,
      message: `Resend ${what}: ${raw.message}`,
    };
  }

  const { status, body } = raw;
  const message =
    stringField(body, "message") ?? `Resend returned HTTP ${status}`;

  if (status >= 200 && status < 300) {
    const ids = messageIdsOf(body);
    if (ids === null || ids.length !== expectedCount) {
      return {
        kind: "needs-review",
        status,
        message: `Resend accepted the batch but returned ${ids?.length ?? "no"} message IDs for ${expectedCount} emails`,
      };
    }
    return { kind: "sent", messageIds: ids };
  }

  if (status === 429)
    return {
      kind: "rate-limited",
      retryAfterSeconds: parseRetryAfterSeconds(raw.retryAfter),
    };
  if (status === 400 || status === 413 || status === 422)
    return { kind: "rejected", status, message };
  if (status === 401 || status === 403)
    return { kind: "unauthorized", status, message };

  if (status === 409) {
    // The same key is still being processed (e.g. a duplicate QStash delivery
    // racing the first). Retrying later gets the cached result; not a conflict.
    if (stringField(body, "name") === "concurrent_idempotent_requests") {
      return { kind: "unavailable", status, message };
    }
    return { kind: "needs-review", status, message };
  }

  // 5xx, and any status Resend does not document for this endpoint: retry.
  // If it never clears, the chunk-failed callback records the failure.
  return { kind: "unavailable", status, message };
}

/** Retry-After as delta-seconds or an HTTP-date, clamped to [1, MAX_RETRY_AFTER_SECONDS]. */
export function parseRetryAfterSeconds(
  value: string | null,
  nowMs: number = Date.now(),
): number {
  const fallback = RESEND_LIMITS.DEFAULT_RETRY_AFTER_SECONDS;
  if (value === null || value.trim() === "") return fallback;

  const trimmed = value.trim();
  let seconds: number;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    seconds = Number(trimmed);
  } else {
    const at = Date.parse(trimmed);
    if (Number.isNaN(at)) return fallback;
    seconds = (at - nowMs) / 1000;
  }
  return Math.min(
    RESEND_LIMITS.MAX_RETRY_AFTER_SECONDS,
    Math.max(1, Math.ceil(seconds)),
  );
}

function messageIdsOf(body: unknown): string[] | null {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return null;
  const ids: unknown[] = data.map(
    (entry) => (entry as { id?: unknown } | null)?.id,
  );
  return ids.every(
    (id): id is string => typeof id === "string" && id.length > 0,
  )
    ? ids
    : null;
}

function stringField(
  body: unknown,
  key: "message" | "name",
): string | undefined {
  const value =
    body !== null && typeof body === "object"
      ? (body as Record<string, unknown>)[key]
      : undefined;
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}
