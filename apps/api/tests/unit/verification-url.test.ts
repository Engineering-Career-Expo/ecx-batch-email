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
