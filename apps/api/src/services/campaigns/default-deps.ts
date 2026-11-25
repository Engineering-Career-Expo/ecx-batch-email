import { env } from "../../config/env.js";
import { db } from "../../db/index.js";
import { handlebarsTestRenderer } from "./adapters/handlebars-renderer.js";
import { createQStashAdapters } from "./adapters/qstash.js";
import { resendTestEmailSender } from "./adapters/resend.js";
import { createTestSendStore } from "./adapters/test-send-store.js";
import { controlConfig } from "./control-config.js";
import { systemClock, type ControlDeps, type ControlSettings } from "./ports.js";

/**
 * THE wiring point for the control plane's dependencies.
 *
 * The queue, email and template entries are stand-ins (./adapters) for modules
 * other workstreams own and that are not on `development` yet. When one lands,
 * swap its entry here to the owner's implementation and delete the stand-in;
 * no service code changes.
 */

export const defaultControlSettings = (): ControlSettings => ({
  allowedSenderDomains: controlConfig.allowedSenderDomains,
  dnsReleaseGatePassed: controlConfig.dnsReleaseGatePassed,
  enforceReleaseGate: controlConfig.enforceReleaseGate,
  senderName: env.DEFAULT_SENDER_NAME,
  senderEmail: env.DEFAULT_SENDER_EMAIL,
});

export function createDefaultControlDeps(): ControlDeps {
  const queue = createQStashAdapters(); // stand-in: services/queue (Divine, Contract 3)
  return {
    settings: defaultControlSettings(),
    db,
    publisher: queue.publisher,
    canceller: queue.canceller,
    watchdog: queue.watchdog,
    renderer: handlebarsTestRenderer(), // stand-in: services/templates (Eyitayo, Contract 2)
    testSender: resendTestEmailSender(), // stand-in: services/email (Divine)
    testSends: createTestSendStore(), // stand-in for campaigns.test_* columns (Mary's schema)
    clock: systemClock,
  };
}
