import { createHash } from "node:crypto";
import { assertSendable } from "./batch-adapter.js";
import type {
  BatchEmailSender,
  BatchSendResult,
  ResendBatchEmailItem,
} from "./types.js";

/** RFC 2606 reserves .invalid, so this can never be a real mailbox. */
export const REJECTED_ADDRESS_PATTERN = /@reject\.invalid$/i;

export interface MockBatchSenderOptions {
  /** Any batch containing an address this matches is refused whole with a 422, like Resend. */
  rejects?: (address: string) => boolean;
  /** Results returned, in order, before normal behaviour resumes (script a 429, a 503, a 401...). */
  script?: BatchSendResult[];
}

export interface MockBatchCall {
  idempotencyKey: string;
  emails: ResendBatchEmailItem[];
  result: BatchSendResult;
}

/**
 * In-memory stand-in for local runs and CI. Models the Resend behaviour the
 * worker depends on:
 *   - atomic rejection: one bad address fails the whole batch;
 *   - idempotency: same key + same payload replays the first success with the
 *     same message IDs; same key + different payload is a 409. That second rule
 *     is what catches a payload that is not byte-identical across retries.
 */
export class MockBatchEmailSender implements BatchEmailSender {
  readonly calls: MockBatchCall[] = [];
  private readonly accepted = new Map<
    string,
    { fingerprint: string; messageIds: string[] }
  >();
  private readonly script: BatchSendResult[];
  private readonly rejects: (address: string) => boolean;

  constructor(options: MockBatchSenderOptions = {}) {
    this.rejects =
      options.rejects ?? ((address) => REJECTED_ADDRESS_PATTERN.test(address));
    this.script = [...(options.script ?? [])];
  }

  /** Queue results for the next calls. */
  enqueue(...results: BatchSendResult[]): void {
    this.script.push(...results);
  }

  async sendBatch(
    emails: readonly ResendBatchEmailItem[],
    idempotencyKey: string,
  ): Promise<BatchSendResult> {
    assertSendable(emails, idempotencyKey);
    const result = this.resolve(emails, idempotencyKey);
    this.calls.push({
      idempotencyKey,
      emails: structuredClone([...emails]),
      result,
    });
    return result;
  }

  private resolve(
    emails: readonly ResendBatchEmailItem[],
    idempotencyKey: string,
  ): BatchSendResult {
    const scripted = this.script.shift();
    if (scripted) return scripted;

    const fingerprint = sha256(JSON.stringify(emails));
    const previous = this.accepted.get(idempotencyKey);
    if (previous) {
      return previous.fingerprint === fingerprint
        ? { kind: "sent", messageIds: [...previous.messageIds] }
        : {
            kind: "needs-review",
            status: 409,
            message:
              "This idempotency key has already been used with a different payload",
          };
    }

    const rejected = emails
      .flatMap((email) => email.to)
      .find((address) => this.rejects(address));
    if (rejected)
      return {
        kind: "rejected",
        status: 422,
        message: `Invalid \`to\` field: ${rejected}`,
      };

    const messageIds = emails.map((_, index) =>
      mockMessageId(idempotencyKey, index),
    );
    this.accepted.set(idempotencyKey, { fingerprint, messageIds });
    return { kind: "sent", messageIds: [...messageIds] };
  }
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** UUID-shaped like Resend's IDs; deterministic per (key, index); unique across keys. */
function mockMessageId(idempotencyKey: string, index: number): string {
  const h = sha256(`${idempotencyKey}#${index}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
