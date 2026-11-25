import { Client } from "@upstash/qstash";
import { ROUTES } from "../../../config/constants.js";
import { env } from "../../../config/env.js";
import { logger } from "../../../lib/logger.js";
import type {
  ChunkPublisher,
  MessageCanceller,
  PublishableChunk,
  PublishedChunk,
  WatchdogScheduler,
} from "../ports.js";

/**
 * Default QStash adapters for the control-plane ports, used until the queue
 * module (services/queue, Contract 3) exists on `development`. Pure I/O: no
 * database access, so callers decide what a result means for chunk state.
 */

/**
 * Message settings, exactly as specified by DISPATCH_FLOW.md s2 "Required
 * QStash Request Headers" (and PRD v2 s3.2 / s3.3 step 4). The watchdog delay
 * is DISPATCH_FLOW.md s6 ("Publish Watchdog with Delay: 60s").
 */
export const DISPATCH_MESSAGE_SETTINGS = {
  /**
   * One key for every campaign. The limit protects the single Resend account,
   * so concurrent campaigns share one budget rather than each getting their own.
   */
  FLOW_CONTROL: { key: "resend-global", rate: 2, period: "1s", parallelism: 3 },
  /** Also QStash's free-plan maximum (PRD v2 s11); a higher value fails the publish there. */
  RETRIES: 3,
  RETRY_DELAY: "max(2000, pow(2, retried) * 2000)",
  TIMEOUT_SECONDS: 60,
  WATCHDOG_DELAY_SECONDS: 60,
} as const;

export const FLOW_CONTROL_KEY = DISPATCH_MESSAGE_SETTINGS.FLOW_CONTROL.key;

/** Messages per QStash batch request and per cancel request. */
export const QSTASH_BATCH_LIMIT = 100;

export const chunkDeduplicationId = (chunkId: string, epoch: number) => `chunk_${chunkId}_e${epoch}`;
export const watchdogDeduplicationId = (campaignId: string, epoch: number) => `watchdog_${campaignId}_e${epoch}`;

/**
 * QStash signs the exact destination URL, and the verifier rebuilds it from
 * APP_BASE_URL (qstash-verify.ts buildVerificationUrl). Building the publish
 * URL from the same value is what keeps the two from drifting.
 */
export const sendChunkUrl = () => `${env.APP_BASE_URL}${ROUTES.INTERNAL_JOBS.SEND_CHUNK}`;
export const chunkFailedUrl = () => `${env.APP_BASE_URL}${ROUTES.INTERNAL_JOBS.CHUNK_FAILED}`;
export const watchdogUrl = () => `${env.APP_BASE_URL}${ROUTES.INTERNAL_JOBS.WATCHDOG}`;

/**
 * The SDK prefixes every request path with "/v2", so its baseUrl must be the
 * bare origin. QSTASH_URL is the REST API base (".../v2", per .env.example),
 * so the version segment is removed before it reaches the SDK.
 */
export function qstashSdkBaseUrl(qstashUrl: string): string {
  return qstashUrl.replace(/\/+$/, "").replace(/\/v2(?:\/publish)?$/, "");
}

/** The request fields this module sends. */
export interface QStashJsonRequest {
  url: string;
  body: Record<string, unknown>;
  deduplicationId: string;
  retries: number;
  retryDelay: string;
  timeout: number;
  delay?: number;
  failureCallback?: string;
  flowControl?: { key: string; rate: number; period: "1s"; parallelism: number };
}

export interface QStashPublishResult {
  messageId: string;
  deduplicated?: boolean;
}

/** The narrow slice of the SDK this module calls; tests substitute a fake. */
export interface QStashApi {
  batchJSON(requests: QStashJsonRequest[]): Promise<QStashPublishResult[]>;
  publishJSON(request: QStashJsonRequest): Promise<QStashPublishResult>;
  cancel(messageIds: string[]): Promise<{ cancelled: number }>;
}

export function sdkQStashApi(
  client: Client = new Client({ token: env.QSTASH_TOKEN, baseUrl: qstashSdkBaseUrl(env.QSTASH_URL) })
): QStashApi {
  return {
    batchJSON: (requests) => client.batchJSON(requests),
    publishJSON: (request) => client.publishJSON(request),
    // messages.deleteMany is deprecated in 2.12; cancel(ids) returns the real count.
    cancel: (messageIds) => client.messages.cancel(messageIds),
  };
}

function assertEpoch(epoch: number): void {
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new RangeError(`epoch must be a non-negative integer, got ${epoch}`);
  }
}

export function chunkMessage(campaignId: string, chunk: PublishableChunk): QStashJsonRequest {
  assertEpoch(chunk.epoch);
  const settings = DISPATCH_MESSAGE_SETTINGS;
  return {
    url: sendChunkUrl(),
    // IDs only: recipient data never transits QStash (DISPATCH_FLOW s2).
    body: { campaignId, chunkId: chunk.id },
    deduplicationId: chunkDeduplicationId(chunk.id, chunk.epoch),
    retries: settings.RETRIES,
    retryDelay: settings.RETRY_DELAY,
    timeout: settings.TIMEOUT_SECONDS,
    failureCallback: chunkFailedUrl(),
    flowControl: { ...settings.FLOW_CONTROL },
  };
}

export function watchdogMessage(campaignId: string, epoch: number): QStashJsonRequest {
  assertEpoch(epoch);
  const settings = DISPATCH_MESSAGE_SETTINGS;
  return {
    url: watchdogUrl(),
    body: { campaignId, epoch },
    deduplicationId: watchdogDeduplicationId(campaignId, epoch),
    delay: settings.WATCHDOG_DELAY_SECONDS,
    retries: settings.RETRIES,
    retryDelay: settings.RETRY_DELAY,
    timeout: settings.TIMEOUT_SECONDS,
    // No flow control: the watchdog never calls Resend, and it must not queue
    // behind a backlog of chunk deliveries on the shared key.
  };
}

function messageIdOf(result: unknown, context: string): string {
  const messageId = (result as Partial<QStashPublishResult> | null | undefined)?.messageId;
  if (typeof messageId !== "string" || messageId.length === 0) {
    throw new Error(`QStash returned no messageId for ${context}`);
  }
  return messageId;
}

export function qstashChunkPublisher(api: QStashApi): ChunkPublisher {
  return {
    async publishCampaignChunks(campaignId, chunks) {
      // Build every message first, so an invalid chunk fails before anything is published.
      const messages = chunks.map((chunk) => chunkMessage(campaignId, chunk));
      const published: PublishedChunk[] = [];

      for (let start = 0; start < messages.length; start += QSTASH_BATCH_LIMIT) {
        const slice = messages.slice(start, start + QSTASH_BATCH_LIMIT);
        const responses = await api.batchJSON(slice);

        // Responses are positional. A length mismatch means the pairing is
        // unknowable, and storing a wrong message ID would make Cancel delete
        // the wrong message, so refuse the whole call.
        if (!Array.isArray(responses) || responses.length !== slice.length) {
          throw new Error(
            `QStash batch returned ${Array.isArray(responses) ? responses.length : "no"} results for ${slice.length} messages`
          );
        }

        responses.forEach((response, offset) => {
          const chunk = chunks[start + offset]!;
          // A deduplicated response still carries the ORIGINAL messageId, which
          // is the one to store.
          published.push({ chunkId: chunk.id, messageId: messageIdOf(response, `chunk ${chunk.id}`) });
        });
      }

      return published;
    },
  };
}

export function qstashMessageCanceller(api: QStashApi): MessageCanceller {
  return {
    async cancelMessages(messageIds) {
      const unique = [...new Set(messageIds.filter((id) => typeof id === "string" && id.length > 0))];
      let cancelled = 0;

      for (let start = 0; start < unique.length; start += QSTASH_BATCH_LIMIT) {
        const slice = unique.slice(start, start + QSTASH_BATCH_LIMIT);
        try {
          const result = await api.cancel(slice);
          cancelled += Number.isSafeInteger(result?.cancelled) ? result.cancelled : 0;
        } catch (err) {
          // Best effort by contract: the database status gate is what stops
          // delivery. A message that survives here is acknowledged and dropped
          // by send-chunk when it sees the campaign is CANCELLED.
          logger.warn({ err, messageCount: slice.length }, "QStash cancel failed for a slice; relying on the status gate");
        }
      }

      return cancelled;
    },
  };
}

export function qstashWatchdogScheduler(api: QStashApi): WatchdogScheduler {
  return {
    async arm(campaignId, epoch) {
      const response = await api.publishJSON(watchdogMessage(campaignId, epoch));
      return messageIdOf(response, `watchdog ${campaignId} e${epoch}`);
    },
  };
}

export function createQStashAdapters(api: QStashApi = sdkQStashApi()) {
  return {
    publisher: qstashChunkPublisher(api),
    canceller: qstashMessageCanceller(api),
    watchdog: qstashWatchdogScheduler(api),
  };
}
