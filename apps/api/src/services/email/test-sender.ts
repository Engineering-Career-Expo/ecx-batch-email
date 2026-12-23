import { createHash } from "node:crypto";
import { env } from "../../config/env.js";
import { logger } from "../../lib/logger.js";
import { resendTestEmailSender } from "../campaigns/adapters/resend.js";
import type { OutgoingTestEmail, TestEmailSender } from "../campaigns/ports.js";

/**
 * The single-email sender behind POST /campaigns/:id/test-send, chosen by
 * EMAIL_PROVIDER like the batch sender (./index.ts createBatchEmailSender), so
 * "mock" means nothing leaves the machine for test sends as well as campaigns.
 *
 * The Resend implementation is still the stand-in in
 * services/campaigns/adapters/resend.ts; this module only chooses.
 */

/**
 * Records instead of sending. The message ID is derived from the idempotency
 * key, as a replay at Resend would return the same ID for the same key.
 */
export class MockTestEmailSender implements TestEmailSender {
  readonly sent: OutgoingTestEmail[] = [];

  async send(email: OutgoingTestEmail): Promise<{ messageId: string }> {
    this.sent.push(email);
    const messageId = `mock_test_${createHash("sha256").update(email.idempotencyKey).digest("hex").slice(0, 24)}`;
    // Local runs only: say plainly that nothing was delivered, so a missing
    // email in the inbox is not mistaken for a provider problem.
    logger.info(
      { emailProvider: "mock", messageId, subject: email.subject },
      "Test email NOT sent (EMAIL_PROVIDER=mock); set EMAIL_PROVIDER=resend to deliver it"
    );
    return { messageId };
  }
}

export function createTestEmailSender(provider: typeof env.EMAIL_PROVIDER = env.EMAIL_PROVIDER): TestEmailSender {
  return provider === "mock" ? new MockTestEmailSender() : resendTestEmailSender();
}
