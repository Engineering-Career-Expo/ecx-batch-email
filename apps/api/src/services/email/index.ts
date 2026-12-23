import { env } from "../../config/env.js";
import { createResendBatchSender } from "./batch-adapter.js";
import { MockBatchEmailSender } from "./mock-adapter.js";
import { createResendClient } from "./resend-client.js";
import type { BatchEmailSender } from "./types.js";

export {
  assertSendable,
  chunkIdempotencyKey,
  classifyBatchResponse,
  createResendBatchSender,
  parseRetryAfterSeconds,
} from "./batch-adapter.js";
export {
  MockBatchEmailSender,
  REJECTED_ADDRESS_PATTERN,
} from "./mock-adapter.js";
export type { MockBatchCall, MockBatchSenderOptions } from "./mock-adapter.js";
export { createTestEmailSender, MockTestEmailSender } from "./test-sender.js";
export { createResendClient, RESEND_API_BASE_URL } from "./resend-client.js";
export type { RawBatchResponse, ResendClient } from "./resend-client.js";
export type {
  BatchEmailSender,
  BatchSendResult,
  ResendBatchEmailItem,
} from "./types.js";

/** The sender the worker uses, chosen by EMAIL_PROVIDER. Tests inject their own instead. */
export function createBatchEmailSender(
  provider: typeof env.EMAIL_PROVIDER = env.EMAIL_PROVIDER,
): BatchEmailSender {
  if (provider === "mock") return new MockBatchEmailSender();
  return createResendBatchSender(
    createResendClient({ apiKey: env.RESEND_API_KEY }),
  );
}
