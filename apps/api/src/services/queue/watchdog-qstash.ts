import {
  QSTASH_BATCH_LIMIT,
  chunkDeduplicationId,
  chunkMessage,
  watchdogDeduplicationId,
  watchdogMessage,
  type QStashApi,
  type QStashJsonRequest,
} from "../campaigns/adapters/qstash.js";
import type { PublishedChunk } from "../campaigns/ports.js";
import type { RepublishableChunk, WatchdogQueue } from "./watchdog.js";

/**
 * QStash side of the watchdog. Built on the message shapes in
 * services/campaigns/adapters/qstash.ts, so a republished chunk or a re-armed
 * watchdog is the same message dispatch sends, differing only in its
 * deduplication ID (and, for runs after the first, the run number).
 *
 * QStash drops a repeated dedup ID for 10 minutes, which is why neither can
 * reuse the dispatch-time ID: the first watchdog run fires 60s after
 * dispatch, well inside that window.
 */

function assertCount(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${value}`);
  }
}

/** chunk_{id}_e{epoch}_a{attempt}: one new message per recovery of a chunk. */
export function republishDeduplicationId(chunkId: string, epoch: number, attempt: number): string {
  assertCount(attempt, "attempt");
  return `${chunkDeduplicationId(chunkId, epoch)}_a${attempt}`;
}

/** Run 0 is what dispatch arms (watchdog_{id}_e{epoch}); later runs add _r{run}. */
export function watchdogRunDeduplicationId(campaignId: string, epoch: number, run: number): string {
  assertCount(run, "run");
  const base = watchdogDeduplicationId(campaignId, epoch);
  return run === 0 ? base : `${base}_r${run}`;
}

export function republishMessage(campaignId: string, chunk: RepublishableChunk): QStashJsonRequest {
  return {
    ...chunkMessage(campaignId, { id: chunk.id, epoch: chunk.epoch }),
    deduplicationId: republishDeduplicationId(chunk.id, chunk.epoch, chunk.attempt),
  };
}

export function watchdogRunMessage(campaignId: string, epoch: number, run: number): QStashJsonRequest {
  const base = watchdogMessage(campaignId, epoch);
  return {
    ...base,
    body: { ...base.body, run },
    deduplicationId: watchdogRunDeduplicationId(campaignId, epoch, run),
  };
}

function messageIdOf(result: unknown, context: string): string {
  const messageId = (result as { messageId?: unknown } | null | undefined)?.messageId;
  if (typeof messageId !== "string" || messageId.length === 0) {
    throw new Error(`QStash returned no messageId for ${context}`);
  }
  return messageId;
}

export function qstashWatchdogQueue(api: QStashApi): WatchdogQueue {
  return {
    async republishChunks(campaignId, chunks) {
      const messages = chunks.map((chunk) => republishMessage(campaignId, chunk));
      const published: PublishedChunk[] = [];

      for (let start = 0; start < messages.length; start += QSTASH_BATCH_LIMIT) {
        const slice = messages.slice(start, start + QSTASH_BATCH_LIMIT);
        const responses = await api.batchJSON(slice);
        // Positional responses: a length mismatch makes the pairing unknowable.
        if (!Array.isArray(responses) || responses.length !== slice.length) {
          throw new Error(
            `QStash batch returned ${Array.isArray(responses) ? responses.length : "no"} results for ${slice.length} messages`
          );
        }
        responses.forEach((response, offset) => {
          const chunk = chunks[start + offset]!;
          published.push({ chunkId: chunk.id, messageId: messageIdOf(response, `chunk ${chunk.id}`) });
        });
      }
      return published;
    },

    async rearm(campaignId, epoch, run) {
      const response = await api.publishJSON(watchdogRunMessage(campaignId, epoch, run));
      return messageIdOf(response, `watchdog ${campaignId} e${epoch} r${run}`);
    },
  };
}
