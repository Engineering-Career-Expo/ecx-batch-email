import { describe, expect, it } from "vitest";
import type { Request } from "express";
import { buildVerificationUrl } from "../../src/api/middlewares/qstash-verify.js";
import { env } from "../../src/config/env.js";

const req = (originalUrl: string) => ({ originalUrl }) as Request;

describe("verification URL reconstruction", () => {
  it("joins the configured public origin to the original path", () => {
    expect(buildVerificationUrl(req("/internal/jobs/send-chunk"))).toBe(
      `${env.APP_BASE_URL}/internal/jobs/send-chunk`
    );
  });

  // The SDK is explicit: "url must equal the URL the message was published to,
  // query string included". Dropping the query would break any published URL
  // that carries one.
  it("keeps a query string, because QStash signed it", () => {
    expect(buildVerificationUrl(req("/internal/jobs/send-chunk?seq=4"))).toBe(
      `${env.APP_BASE_URL}/internal/jobs/send-chunk?seq=4`
    );
  });

  // "...(QStash drops upstash-* query parameters)", so they were not signed.
  it("strips upstash-* parameters, which QStash removes before delivery", () => {
    expect(buildVerificationUrl(req("/internal/jobs/send-chunk?upstash-retries=3&seq=4"))).toBe(
      `${env.APP_BASE_URL}/internal/jobs/send-chunk?seq=4`
    );
  });

  it("leaves no dangling ? when every parameter was an upstash one", () => {
    expect(buildVerificationUrl(req("/internal/jobs/send-chunk?upstash-retries=3"))).toBe(
      `${env.APP_BASE_URL}/internal/jobs/send-chunk`
    );
  });

  it("never produces a double slash, since APP_BASE_URL has trailing slashes stripped", () => {
    expect(buildVerificationUrl(req("/internal/jobs/watchdog"))).not.toContain("//internal");
  });
});

/**
 * QStash signs the URL character for character. Re-serialising the query
 * through URLSearchParams silently rewrites it — `%20` becomes `+`, escapes
 * are normalised, and the result verifies against nothing. These pin the
 * surviving parameters as a byte-for-byte copy of what arrived.
 */
describe("query string fidelity", () => {
  it("leaves a percent-encoded space as %20 rather than +", () => {
    expect(buildVerificationUrl(req("/internal/jobs/watchdog?label=a%20b"))).toBe(
      `${env.APP_BASE_URL}/internal/jobs/watchdog?label=a%20b`
    );
  });

  it("leaves a + as +, rather than re-encoding it as %2B", () => {
    expect(buildVerificationUrl(req("/internal/jobs/watchdog?label=a+b"))).toBe(
      `${env.APP_BASE_URL}/internal/jobs/watchdog?label=a+b`
    );
  });

  it("preserves parameter order, repeats and bare keys", () => {
    const query = "b=2&a=1&a=3&flag&upstash-retries=0&c=%C3%A9";

    expect(buildVerificationUrl(req(`/internal/jobs/watchdog?${query}`))).toBe(
      `${env.APP_BASE_URL}/internal/jobs/watchdog?b=2&a=1&a=3&flag&c=%C3%A9`
    );
  });

  it("strips an upstash-* parameter wherever it sits, and only that parameter", () => {
    expect(buildVerificationUrl(req("/internal/jobs/watchdog?upstash-method=POST&seq=4&upstash-delay=10s"))).toBe(
      `${env.APP_BASE_URL}/internal/jobs/watchdog?seq=4`
    );
  });

  it("keeps a parameter whose name merely contains upstash", () => {
    expect(buildVerificationUrl(req("/internal/jobs/watchdog?via-upstash-queue=1"))).toBe(
      `${env.APP_BASE_URL}/internal/jobs/watchdog?via-upstash-queue=1`
    );
  });
});
