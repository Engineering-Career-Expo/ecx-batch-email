import { RESEND_LIMITS, RETRY_POLICY } from "../../config/constants.js";
import type { BatchEmailSender, BatchSendResult, ResendBatchEmailItem } from "../email/types.js";

/**
 * Sub-batch bisection (DISPATCH_FLOW s5).
 *
 * Resend's batch endpoint is atomic: one unacceptable email rejects all of
 * them. Given a batch Resend has just rejected, this splits it in half and
 * sends each half under its own derived idempotency key, recursing into any
 * half that is rejected again, until every email is either accepted or
 * isolated as a single rejected email.
 *
 * Pure with respect to the database: it returns what happened and the caller
 * commits it. Every sub-batch payload is a slice of the frozen, already
 * rendered batch and every key is derived from the tree path, so a retry that
 * repeats the bisection replays the halves Resend already accepted instead of
 * sending them twice.
 */

/** Outcomes that stop the bisection: none of them is about the payload. */
export type BisectionStop = Extract<BatchSendResult, { kind: "rate-limited" | "unavailable" | "unauthorized" | "needs-review" }>;

export interface RejectedEmail {
  /** Position in the batch passed in. */
  index: number;
  /** Resend's status for the single-email batch, or for the node whose split hit the depth cap. */
  status: number;
  message: string;
  reason: "PROVIDER_REJECTED" | "BISECT_DEPTH_EXCEEDED";
}

export type BisectionResult =
  /** Every email is accounted for: messageIds[i] is set, or i is in rejected. */
  | {
      kind: "resolved";
      messageIds: (string | null)[];
      rejected: RejectedEmail[];
      calls: number;
      depth: number;
    }
  /**
   * Stopped before every email was accounted for. Nothing is committed for an
   * aborted bisection: a retry repeats it, and the halves already accepted
   * are replayed by Resend under the same keys.
   */
  | {
      kind: "aborted";
      cause: BisectionStop;
      /** True when the time budget, not Resend, ended it. */
      budgetExhausted: boolean;
      calls: number;
      depth: number;
    };

export interface BisectionOptions {
  /** Idempotency key for a node of the tree, given its L/R path from the root (never ""). */
  keyFor: (path: string) => string;
  /** Epoch ms. No Resend call starts unless its timeout would still fall before this. */
  deadlineMs: number;
  maxDepth?: number;
  spacingMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class Abort {
  constructor(
    readonly cause: BisectionStop,
    readonly budgetExhausted: boolean
  ) {}
}

export async function bisectRejectedBatch(
  emails: readonly ResendBatchEmailItem[],
  rootRejection: { status: number; message: string },
  sender: BatchEmailSender,
  options: BisectionOptions
): Promise<BisectionResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const maxDepth = options.maxDepth ?? RETRY_POLICY.MAX_BISECT_DEPTH;
  const spacingMs = options.spacingMs ?? RETRY_POLICY.BISECT_CALL_SPACING_MS;

  const messageIds: (string | null)[] = emails.map(() => null);
  const rejected: RejectedEmail[] = [];
  let calls = 0;
  let depth = 0;

  /** Would a call started after waitMs still time out before the deadline? */
  const fits = (waitMs: number) => now() + waitMs + RESEND_LIMITS.BATCH_TIMEOUT_MS <= options.deadlineMs;

  const budgetExhausted = (): Abort =>
    new Abort(
      { kind: "unavailable", status: null, message: "Bisection stopped: the handler's time budget ran out" },
      true
    );

  /** Sends one node, waiting out 429s while the budget allows. */
  async function send(path: string, indices: readonly number[]): Promise<BatchSendResult> {
    for (;;) {
      if (!fits(spacingMs)) throw budgetExhausted();
      await sleep(spacingMs);
      calls += 1;
      const result = await sender.sendBatch(
        indices.map((i) => emails[i]!),
        options.keyFor(path)
      );
      if (result.kind !== "rate-limited") return result;

      const waitMs = result.retryAfterSeconds * 1000;
      if (!fits(waitMs + spacingMs)) throw new Abort(result, true);
      await sleep(waitMs);
    }
  }

  /** The node at `path`, holding `indices`, was just rejected with `rejection`. */
  async function settle(path: string, indices: readonly number[], rejection: { status: number; message: string }) {
    if (indices.length === 1) {
      rejected.push({ index: indices[0]!, ...rejection, reason: "PROVIDER_REJECTED" });
      return;
    }
    if (path.length >= maxDepth) {
      for (const index of indices) rejected.push({ index, ...rejection, reason: "BISECT_DEPTH_EXCEEDED" });
      return;
    }

    const mid = Math.ceil(indices.length / 2);
    const halves: [string, readonly number[]][] = [
      [`${path}L`, indices.slice(0, mid)],
      [`${path}R`, indices.slice(mid)],
    ];

    for (const [childPath, part] of halves) {
      depth = Math.max(depth, childPath.length);
      const result = await send(childPath, part);
      switch (result.kind) {
        case "sent":
          part.forEach((index, k) => {
            messageIds[index] = result.messageIds[k]!;
          });
          break;
        case "rejected":
          await settle(childPath, part, result);
          break;
        default:
          throw new Abort(result, false);
      }
    }
  }

  try {
    await settle("", emails.map((_, i) => i), rootRejection);
    return { kind: "resolved", messageIds, rejected, calls, depth };
  } catch (err) {
    if (err instanceof Abort) {
      return { kind: "aborted", cause: err.cause, budgetExhausted: err.budgetExhausted, calls, depth };
    }
    throw err;
  }
}
