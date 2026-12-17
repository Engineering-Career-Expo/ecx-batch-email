import { describe, expect, it } from "vitest";
import {
  type UpstashLimitResult,
  toDecision,
  upstashBackend,
} from "../../src/lib/rate-limit-backend.js";

const policy = { name: "unit", limit: 10, windowSeconds: 60 };
const NOW = 1_700_000_000_000;

const result = (over: Partial<UpstashLimitResult> = {}): UpstashLimitResult => ({
  success: true,
  limit: 10,
  remaining: 9,
  reset: NOW + 30_000,
  ...over,
});

describe("Upstash result mapping", () => {
  it("passes the limit, remaining and reset through unchanged", () => {
    expect(toDecision(result(), NOW)).toMatchObject({
      allowed: true,
      limit: 10,
      remaining: 9,
      resetAt: NOW + 30_000,
    });
  });

  it("blocks when Upstash says the window is exhausted", () => {
    expect(toDecision(result({ success: false, remaining: 0 }), NOW).allowed).toBe(false);
  });

  // reset is unix MILLISECONDS. Treating it as seconds would make Retry-After
  // absurd; dividing wrongly is the easiest mistake in this file.
  it("converts the millisecond reset into whole seconds, rounding up", () => {
    expect(toDecision(result({ reset: NOW + 30_000 }), NOW).retryAfterSeconds).toBe(30);
    expect(toDecision(result({ reset: NOW + 30_001 }), NOW).retryAfterSeconds).toBe(31);
  });

  // A Retry-After of 0 reads as "retry immediately", which turns a rate limit
  // into a hot loop against the very endpoint being protected.
  it("never emits a zero or negative Retry-After, even if the window already reset", () => {
    expect(toDecision(result({ reset: NOW - 60_000 }), NOW).retryAfterSeconds).toBe(1);
    expect(toDecision(result({ reset: NOW }), NOW).retryAfterSeconds).toBe(1);
  });

  it("rounds a sub-second remainder up to one second rather than down to zero", () => {
    expect(toDecision(result({ reset: NOW + 400 }), NOW).retryAfterSeconds).toBe(1);
  });
});

describe("upstashBackend with an injected limiter", () => {
  it("reports itself as the upstash backend, not the memory fallback", () => {
    expect(upstashBackend(policy, { limit: async () => result() }).kind).toBe("upstash");
  });

  it("forwards the namespaced key to the limiter untouched", async () => {
    const seen: string[] = [];
    const backend = upstashBackend(policy, {
      limit: async (key) => {
        seen.push(key);
        return result();
      },
    });

    await backend.check("login:ada@ecx.test|10.0.0.1");

    expect(seen).toEqual(["login:ada@ecx.test|10.0.0.1"]);
  });

  it("surfaces a block from Upstash as a disallowed decision", async () => {
    const backend = upstashBackend(policy, {
      limit: async () => result({ success: false, remaining: 0, reset: Date.now() + 5_000 }),
    });

    const decision = await backend.check("k");

    expect(decision.allowed).toBe(false);
    expect(decision.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  // A Redis outage must not silently stop limiting. The error propagates to
  // the middleware's catch and becomes a 500, rather than an open door.
  it("propagates a backend failure instead of failing open", async () => {
    const backend = upstashBackend(policy, {
      limit: async () => {
        throw new Error("redis unreachable");
      },
    });

    await expect(backend.check("k")).rejects.toThrow(/redis unreachable/);
  });
});

describe("upstashBackend refund", () => {
  it("refunds with a negative rate on the same key", async () => {
    const calls: { key: string; rate: number | undefined }[] = [];
    const backend = upstashBackend(policy, {
      limit: async (key, options) => {
        calls.push({ key, rate: options?.rate });
        return result();
      },
    });

    await backend.refund("login-email:ada@ecx.test");

    expect(calls).toEqual([{ key: "login-email:ada@ecx.test", rate: -1 }]);
  });

  it("consumes one unit on check, never passing a rate", async () => {
    const rates: (number | undefined)[] = [];
    const backend = upstashBackend(policy, {
      limit: async (_key, options) => {
        rates.push(options?.rate);
        return result();
      },
    });

    await backend.check("k");

    expect(rates).toEqual([undefined]);
  });

  // A refund across a window boundary can leave the current window at -1,
  // which Upstash reports as limit + 1 remaining.
  it("clamps remaining to the limit", async () => {
    const backend = upstashBackend(policy, { limit: async () => result({ remaining: 11 }) });

    expect(await backend.refund("k")).toMatchObject({ allowed: true, remaining: 10 });
  });

  it("propagates a backend failure for the caller to handle", async () => {
    const backend = upstashBackend(policy, {
      limit: async () => {
        throw new Error("redis unreachable");
      },
    });

    await expect(backend.refund("k")).rejects.toThrow(/redis unreachable/);
  });
});
