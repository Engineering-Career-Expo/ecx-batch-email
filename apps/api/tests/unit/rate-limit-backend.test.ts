import { describe, expect, it } from "vitest";
import { memoryBackend } from "../../src/lib/rate-limit-backend.js";

const policy = { name: "unit", limit: 2, windowSeconds: 1 };

describe("memory backend", () => {
  it("counts down and then blocks", async () => {
    const backend = memoryBackend(policy);

    expect(await backend.check("k")).toMatchObject({ allowed: true, remaining: 1 });
    expect(await backend.check("k")).toMatchObject({ allowed: true, remaining: 0 });
    expect(await backend.check("k")).toMatchObject({ allowed: false, remaining: 0 });
  });

  it("keys are independent", async () => {
    const backend = memoryBackend(policy);

    await backend.check("a");
    await backend.check("a");

    expect(await backend.check("a")).toMatchObject({ allowed: false });
    expect(await backend.check("b")).toMatchObject({ allowed: true });
  });

  it("starts a fresh window once the old one expires", async () => {
    const backend = memoryBackend({ ...policy, windowSeconds: 0.05 });

    await backend.check("k");
    await backend.check("k");
    expect(await backend.check("k")).toMatchObject({ allowed: false });

    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(await backend.check("k")).toMatchObject({ allowed: true });
  });

  it("always reports at least one second of Retry-After, never zero", async () => {
    const backend = memoryBackend({ ...policy, windowSeconds: 0.01 });

    const decision = await backend.check("k");

    expect(decision.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });
});
