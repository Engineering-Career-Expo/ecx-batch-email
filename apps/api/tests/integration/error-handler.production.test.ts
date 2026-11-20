import express, { type Express } from "express";
import { describe, expect, it, vi } from "vitest";
import request from "supertest";

// Force the production branch without a production env, which would otherwise
// require https APP_BASE_URL and live Upstash credentials. Isolated to this
// file: vitest runs each test file in its own fork.
vi.mock("../../src/config/env.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/config/env.js")>();
  return { ...actual, isProduction: true };
});

const { fallbackErrorHandler } = await import("../../src/api/middlewares/errors/index.js");
const { requestContext } = await import("../../src/api/middlewares/request-context.js");
const { asyncHandler } = await import("../../src/lib/async-handler.js");
const { ForbiddenError } = await import("../../src/lib/errors.js");

function probeApp(): Express {
  const app = express();
  app.use(requestContext);
  app.use(
    "/boom",
    asyncHandler(async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:5432 password=hunter2");
    })
  );
  app.use(
    "/forbidden",
    asyncHandler(async () => {
      throw new ForbiddenError("You cannot send for the Robotics track");
    })
  );
  app.use(fallbackErrorHandler);
  return app;
}

const app = probeApp();

describe("error handler in production", () => {
  it("never leaks an unexpected error's message to the caller", async () => {
    const res = await request(app).get("/boom");

    expect(res.status).toBe(500);
    expect(res.body.error.message).toBe("Internal server error");
    expect(JSON.stringify(res.body)).not.toContain("hunter2");
    expect(JSON.stringify(res.body)).not.toContain("10.0.0.5");
  });

  it("still returns the real message for expected 4xx, which the dashboard shows the user", async () => {
    const res = await request(app).get("/forbidden");

    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe("You cannot send for the Robotics track");
  });

  it("always returns a requestId so a user can quote it in a support request", async () => {
    const res = await request(app).get("/boom");

    expect(res.body.requestId).toEqual(expect.any(String));
  });
});
