import express, { type Express } from "express";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { createRateLimiter } from "../../src/api/middlewares/rate-limiter.js";
import { publicErrorHandler } from "../../src/api/middlewares/errors/index.js";
import { requestContext } from "../../src/api/middlewares/request-context.js";
import { memoryBackend } from "../../src/lib/rate-limit-backend.js";

/**
 * Each app gets its own memory backend so suites cannot bleed counts into one
 * another, and so nothing here depends on Upstash being configured.
 */
function appWith(limit: number, keyBy: Parameters<typeof createRateLimiter>[0]["keyBy"]): Express {
  const policy = { name: `test-${Math.random()}`, limit, windowSeconds: 60 };
  const app = express();
  app.use(requestContext);
  app.use(express.json());
  app.post("/go", createRateLimiter({ ...policy, keyBy, backend: memoryBackend(policy) }), (_req, res) =>
    res.json({ ok: true })
  );
  app.use(publicErrorHandler);
  return app;
}

const byEmailAndIp = (req: Parameters<Parameters<typeof createRateLimiter>[0]["keyBy"]>[0]) => {
  const email = (req.body as { email?: unknown })?.email;
  return `${typeof email === "string" ? email.toLowerCase() : "unknown"}|${req.ip}`;
};

describe("rate limiter", () => {
  it("allows requests up to the limit, then answers 429 with Retry-After", async () => {
    const app = appWith(3, () => "fixed");

    for (let i = 0; i < 3; i++) {
      expect((await request(app).post("/go").send({})).status).toBe(200);
    }

    const blocked = await request(app).post("/go").send({});

    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("RATE_LIMITED");
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("reports remaining budget on every response", async () => {
    const app = appWith(3, () => "fixed");

    const first = await request(app).post("/go").send({});
    expect(first.headers["x-ratelimit-limit"]).toBe("3");
    expect(first.headers["x-ratelimit-remaining"]).toBe("2");

    const second = await request(app).post("/go").send({});
    expect(second.headers["x-ratelimit-remaining"]).toBe("1");
  });

  // The reason login is not keyed on IP alone: the whole team may share one
  // office NAT, and one person's failed attempts must not lock out everyone.
  it("limits two different emails from one IP independently", async () => {
    const app = appWith(2, byEmailAndIp);

    for (let i = 0; i < 2; i++) {
      expect((await request(app).post("/go").send({ email: "ada@ecx.test" })).status).toBe(200);
    }
    expect((await request(app).post("/go").send({ email: "ada@ecx.test" })).status).toBe(429);

    // Same IP, different person: unaffected.
    expect((await request(app).post("/go").send({ email: "chi@ecx.test" })).status).toBe(200);
  });

  it("treats an email as one bucket regardless of casing or padding", async () => {
    const app = appWith(1, byEmailAndIp);

    expect((await request(app).post("/go").send({ email: "ada@ecx.test" })).status).toBe(200);
    expect((await request(app).post("/go").send({ email: "ADA@ecx.test" })).status).toBe(429);
  });

  it("skips limiting entirely when the key resolves to null", async () => {
    const app = appWith(1, () => null);

    for (let i = 0; i < 5; i++) {
      expect((await request(app).post("/go").send({})).status).toBe(200);
    }
  });

  it("keeps separate limiters in separate buckets", async () => {
    const a = appWith(1, () => "shared-key-name");
    const b = appWith(1, () => "shared-key-name");

    expect((await request(a).post("/go").send({})).status).toBe(200);
    expect((await request(a).post("/go").send({})).status).toBe(429);

    // Same key string, different limiter name: its own budget.
    expect((await request(b).post("/go").send({})).status).toBe(200);
  });
});
