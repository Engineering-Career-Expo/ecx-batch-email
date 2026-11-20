import { describe, expect, it } from "vitest";
import { outcomeToResponse } from "../../src/api/routes/internal/job-route.js";
import {
  campaignHalted,
  committed,
  leaseHeld,
  nonRetryable,
  providerUnavailable,
  rateLimited,
  type JobOutcome,
} from "../../src/lib/job-outcome.js";
import { NON_RETRYABLE_HEADER } from "../../src/config/constants.js";

describe("JobOutcome -> QStash response", () => {
  it("acknowledges committed work with 200", () => {
    expect(outcomeToResponse(committed()).status).toBe(200);
  });

  // The least obvious rule in the system: a paused campaign returns SUCCESS.
  // A non-2xx would make QStash retry every queued chunk of that campaign.
  it("answers a halted campaign with 200 so the message is consumed instead of retried in a storm", () => {
    const held = outcomeToResponse(campaignHalted("HELD", "campaign paused by user"));
    expect(held.status).toBe(200);
    expect(held.body.chunkStatus).toBe("HELD");
    expect(held.headers[NON_RETRYABLE_HEADER]).toBeUndefined();

    expect(outcomeToResponse(campaignHalted("CANCELLED", "cancelled")).status).toBe(200);
  });

  it("asks for a retry with Retry-After when the lease is held", () => {
    const res = outcomeToResponse(leaseHeld(30));
    expect(res.status).toBe(503);
    expect(res.headers["Retry-After"]).toBe("30");
  });

  it("forwards the provider's Retry-After on a rate limit", () => {
    const res = outcomeToResponse(rateLimited(7));
    expect(res.status).toBe(429);
    expect(res.headers["Retry-After"]).toBe("7");
  });

  it("stays retryable when the provider is unavailable", () => {
    const res = outcomeToResponse(providerUnavailable(503, "resend 5xx"));
    expect(res.status).toBe(503);
    expect(res.headers[NON_RETRYABLE_HEADER]).toBeUndefined();
  });

  it("sends 489 WITH the non-retryable header, never one without the other", () => {
    const res = outcomeToResponse(nonRetryable("idempotency key conflict"));
    expect(res.status).toBe(489);
    expect(res.headers[NON_RETRYABLE_HEADER]).toBe("true");
  });

  it("only ever marks non-retryable deliberately: no other outcome carries the header", () => {
    const retryable: JobOutcome[] = [
      committed(),
      campaignHalted("HELD", "paused"),
      leaseHeld(30),
      rateLimited(7),
      providerUnavailable(500),
    ];

    for (const outcome of retryable) {
      expect(outcomeToResponse(outcome).headers[NON_RETRYABLE_HEADER]).toBeUndefined();
    }
  });

  it("throws rather than guessing when handed an outcome nobody mapped", () => {
    // The `never` check makes this a BUILD error for a real new variant; this
    // guards the runtime path for anything that slips past the type system.
    const rogue = { kind: "invented-later" } as unknown as JobOutcome;

    expect(() => outcomeToResponse(rogue)).toThrow(/Unmapped job outcome/);
  });
});
