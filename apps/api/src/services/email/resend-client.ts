import { RESEND_LIMITS } from "../../config/constants.js";

export const RESEND_API_BASE_URL = "https://api.resend.com";

/**
 * One POST /emails/batch, before interpretation. "http" means Resend answered
 * (with any status); "timeout" and "network" mean it did not.
 */
export type RawBatchResponse =
  | {
      transport: "http";
      status: number;
      retryAfter: string | null;
      body: unknown;
    }
  | { transport: "timeout" | "network"; message: string };

export interface ResendClient {
  postBatch(
    payload: readonly unknown[],
    idempotencyKey: string,
  ): Promise<RawBatchResponse>;
}

export interface ResendClientOptions {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  /** Injected in tests. */
  fetch?: typeof fetch;
}

/**
 * Raw HTTP rather than the SDK: resend@4 keeps only the JSON body of an error
 * response and drops the status and headers. The worker needs Retry-After on
 * a 429, and the real status to choose between bisecting, pausing and retrying.
 */
export function createResendClient(options: ResendClientOptions): ResendClient {
  const url = `${(options.baseUrl ?? RESEND_API_BASE_URL).replace(/\/+$/, "")}/emails/batch`;
  const timeoutMs = options.timeoutMs ?? RESEND_LIMITS.BATCH_TIMEOUT_MS;
  const doFetch = options.fetch ?? fetch;

  return {
    async postBatch(payload, idempotencyKey) {
      // One signal covers the request AND reading the body: a 200 whose body
      // never arrives is a timeout too, and the retry replays it by key.
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        const response = await doFetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(payload),
          signal,
        });
        const text = await response.text();
        return {
          transport: "http",
          status: response.status,
          retryAfter:
            response.headers.get("retry-after") ??
            response.headers.get("ratelimit-reset"),
          body: parseJson(text),
        };
      } catch (err) {
        return {
          transport: signal.aborted ? "timeout" : "network",
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

function parseJson(text: string): unknown {
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
