import { describe, expect, it } from "vitest";
import { QSTASH_CONFIG } from "../../../src/config/constants.js";
import { HANDLER_P95_SECONDS, estimateSeconds, periodSeconds } from "../../../src/services/campaigns/dispatch.js";

describe("periodSeconds", () => {
  it("converts QStash period strings to seconds", () => {
    expect(periodSeconds("1s")).toBe(1);
    expect(periodSeconds("30s")).toBe(30);
    expect(periodSeconds("2m")).toBe(120);
    expect(periodSeconds("1h")).toBe(3600);
  });

  it.each(["", "1", "s", "1.5s", "-1s", "1d", " 1s", "1s "])("rejects %j", (period) => {
    expect(() => periodSeconds(period)).toThrow(/Unsupported QStash flow-control period/);
  });

  it("accepts the configured period", () => {
    expect(periodSeconds(QSTASH_CONFIG.FLOW_CONTROL.PERIOD)).toBeGreaterThan(0);
  });
});

describe("estimateSeconds", () => {
  const { RATE, PERIOD, PARALLELISM } = QSTASH_CONFIG.FLOW_CONTROL;

  it("is the slower of the rate and concurrency bounds, from QSTASH_CONFIG", () => {
    for (const chunks of [1, 3, 10, 101]) {
      const rateBound = (chunks / RATE) * periodSeconds(PERIOD);
      const concurrencyBound = (chunks * HANDLER_P95_SECONDS) / PARALLELISM;
      expect(estimateSeconds(chunks)).toBe(Math.ceil(Math.max(rateBound, concurrencyBound)));
    }
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("returns 0 for %p chunks", (chunks) => {
    expect(estimateSeconds(chunks)).toBe(0);
  });
});
