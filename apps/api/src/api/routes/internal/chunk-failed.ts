import type { Request } from "express";
import { nonRetryable, type JobOutcome } from "../../../lib/job-outcome.js";
import { parseFailureCallback, recordChunkFailure, type ChunkFailedDeps } from "../../../services/queue/chunk-failed.js";

/**
 * POST /internal/jobs/chunk-failed, QStash's failure callback for send-chunk
 * messages. The router has already verified the signature.
 */
export function createChunkFailedHandler(deps: ChunkFailedDeps) {
  return async (req: Request): Promise<JobOutcome> => {
    const parsed = parseFailureCallback(req.rawBody);
    if (!parsed.ok) {
      // Signed by QStash, so this is not an attacker: a callback shape we do
      // not understand, which no redelivery will change.
      req.log.error({ reason: parsed.reason, details: parsed.details }, "chunk-failed: unreadable failure callback");
      return nonRetryable(parsed.reason, parsed.details);
    }

    const { failure } = parsed;
    const log = req.log.child({
      campaignId: failure.campaignId,
      chunkId: failure.chunkId,
      sourceMessageId: failure.sourceMessageId,
    });
    return recordChunkFailure(failure, deps, log);
  };
}
