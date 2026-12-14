import type { Request } from "express";
import { z } from "zod";
import { nonRetryable, type JobOutcome } from "../../../lib/job-outcome.js";
import { sendChunk, type SendChunkDeps } from "../../../services/queue/send-chunk.js";

/**
 * The message body QStash delivers: IDs only (DISPATCH_FLOW s2 "Payload
 * Minimization"). The publisher is services/campaigns/adapters/qstash.ts
 * chunkMessage().
 */
export const sendChunkBodySchema = z.object({
  campaignId: z.string().uuid(),
  chunkId: z.string().uuid(),
});

/**
 * POST /internal/jobs/send-chunk. The router has already verified the
 * signature over the raw bytes (step 1), so the body is parsed from those
 * same bytes here.
 */
export function createSendChunkHandler(deps: SendChunkDeps) {
  return async (req: Request): Promise<JobOutcome> => {
    const body = parseBody(req.rawBody);
    if (!body.success) {
      // Signed, so it came from our publisher: a bug, and the same bytes will
      // fail the same way on every redelivery.
      req.log.error({ issues: body.error.issues }, "send-chunk: signed body is not a valid job payload");
      return nonRetryable("INVALID_JOB_PAYLOAD", body.error.issues);
    }

    const log = req.log.child({ campaignId: body.data.campaignId, chunkId: body.data.chunkId });
    return sendChunk(body.data, deps, log);
  };
}

function parseBody(raw: Buffer | undefined) {
  let json: unknown;
  try {
    json = JSON.parse(raw?.toString("utf8") ?? "");
  } catch {
    json = undefined;
  }
  return sendChunkBodySchema.safeParse(json);
}
