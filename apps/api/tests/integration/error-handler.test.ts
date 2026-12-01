import express, { type Express } from "express";
import { describe, expect, it } from "vitest";
import request from "supertest";
import {
  fallbackErrorHandler,
  internalJobErrorHandler,
  notFoundHandler,
  publicErrorHandler,
  webhookErrorHandler,
} from "../../src/api/middlewares/errors/index.js";
import { requestContext } from "../../src/api/middlewares/request-context.js";
import { asyncHandler } from "../../src/lib/async-handler.js";
import {
  ForbiddenError,
  LeaseHeldError,
  NonRetryableError,
  RateLimitedError,
  UnauthorizedError,
} from "../../src/lib/errors.js";
import { API_V1_PREFIX, INTERNAL_JOBS_PREFIX } from "../../src/config/constants.js";

const WEBHOOKS_PREFIX = `${API_V1_PREFIX}/webhooks`;

/**
 * Mirrors createApp()'s mounting exactly: each route class owns its body
 * parser and its error handler, at its own prefix. Nothing inspects req.path —
 * Express's router performs the classification, which is the behaviour under
 * test here as much as the handlers themselves.
 */
function probeApp(): Express {
  const app = express();
  app.use(requestContext);

  const throwIt = (make: () => Error) =>
    asyncHandler(async () => {
      throw make();
    });

  // Class 1 — internal jobs
  app.use(INTERNAL_JOBS_PREFIX, express.raw({ type: "*/*", limit: "1kb" }));
  app.post(`${INTERNAL_JOBS_PREFIX}/non-retryable`, throwIt(() => new NonRetryableError("idempotency key conflict")));
  app.post(`${INTERNAL_JOBS_PREFIX}/lease`, throwIt(() => new LeaseHeldError(30)));
  app.post(`${INTERNAL_JOBS_PREFIX}/boom`, throwIt(() => new Error("pooler connection reset")));
  app.post(`${INTERNAL_JOBS_PREFIX}/ok`, (_req, res) => res.json({ ok: true }));
  app.use(INTERNAL_JOBS_PREFIX, internalJobErrorHandler);

  // Class 2 — webhooks, registered before the broader /api/v1 handler
  app.use(WEBHOOKS_PREFIX, express.raw({ type: "*/*", limit: "1kb" }));
  app.post(`${WEBHOOKS_PREFIX}/ok`, (_req, res) => res.json({ ok: true }));
  app.post(`${WEBHOOKS_PREFIX}/boom`, throwIt(() => new Error("ledger write failed")));
  app.use(WEBHOOKS_PREFIX, webhookErrorHandler);

  // Class 3 — public control plane
  app.use(express.json({ limit: "1kb" }));
  app.get(`${API_V1_PREFIX}/unauthorized`, throwIt(() => new UnauthorizedError()));
  app.get(`${API_V1_PREFIX}/forbidden`, throwIt(() => new ForbiddenError()));
  app.get(`${API_V1_PREFIX}/limited`, throwIt(() => new RateLimitedError(12)));
  app.get(`${API_V1_PREFIX}/leaked-job-error`, throwIt(() => new NonRetryableError("leaked internal signal")));
  app.post(`${API_V1_PREFIX}/echo`, (_req, res) => res.json({ ok: true }));
  app.use(API_V1_PREFIX, publicErrorHandler);

  app.use(notFoundHandler);
  app.use(fallbackErrorHandler);
  return app;
}

const app = probeApp();
const oversized = "x".repeat(4096);

describe("internal job routes speak the QStash redelivery contract", () => {
  // Upstash docs: respond 489 AND send Upstash-NonRetryable-Error: true;
  // "when this header is present, QStash will immediately mark the message as
  // failed". The two always travel together.
  it("sends 489 together with the header QStash keys on", async () => {
    const res = await request(app).post(`${INTERNAL_JOBS_PREFIX}/non-retryable`).send("{}");

    expect(res.status).toBe(489);
    expect(res.headers["upstash-nonretryable-error"]).toBe("true");
    expect(res.body.error.code).toBe("NON_RETRYABLE");
  });

  it("sends 503 with Retry-After when another invocation holds the lease", async () => {
    const res = await request(app).post(`${INTERNAL_JOBS_PREFIX}/lease`).send("{}");

    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("30");
  });

  it("keeps an unknown exception RETRYABLE at 500, so a transient fault is not mistaken for a poison message", async () => {
    const res = await request(app).post(`${INTERNAL_JOBS_PREFIX}/boom`).send("{}");

    expect(res.status).toBe(500);
    expect(res.headers["upstash-nonretryable-error"]).toBeUndefined();
  });

  it("treats an unparseable body as non-retryable, since those bytes can never verify", async () => {
    const res = await request(app)
      .post(`${INTERNAL_JOBS_PREFIX}/ok`)
      .set("Content-Type", "application/json")
      .send(oversized);

    expect(res.status).toBe(489);
    expect(res.headers["upstash-nonretryable-error"]).toBe("true");
  });
});

describe("webhook routes follow Svix redelivery conventions", () => {
  it("rejects an unparseable payload with 4xx so Svix does not redeliver it", async () => {
    const res = await request(app)
      .post(`${WEBHOOKS_PREFIX}/ok`)
      .set("Content-Type", "application/json")
      .send(oversized);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("MALFORMED_BODY");
  });

  it("returns 5xx on a genuine server fault so the event IS redelivered rather than lost", async () => {
    const res = await request(app).post(`${WEBHOOKS_PREFIX}/boom`).send("{}");

    expect(res.status).toBe(500);
  });
});

describe("public control plane speaks ordinary HTTP", () => {
  it("returns 401 and 403 in the shared envelope", async () => {
    const unauth = await request(app).get(`${API_V1_PREFIX}/unauthorized`);
    expect(unauth.status).toBe(401);
    expect(unauth.body.error.code).toBe("UNAUTHORIZED");
    expect(unauth.body.requestId).toEqual(expect.any(String));

    const forbidden = await request(app).get(`${API_V1_PREFIX}/forbidden`);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe("FORBIDDEN");
  });

  it("forwards Retry-After on a public 429", async () => {
    const res = await request(app).get(`${API_V1_PREFIX}/limited`);

    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("12");
  });

  it("does not translate a job-only error: 489 is an Upstash convention, meaningless to a browser", async () => {
    const res = await request(app).get(`${API_V1_PREFIX}/leaked-job-error`);

    expect(res.status).toBe(500);
    expect(res.headers["upstash-nonretryable-error"]).toBeUndefined();
    expect(res.body.error.code).toBe("INTERNAL_ERROR");
  });

  it("rejects malformed JSON as 400 rather than 500", async () => {
    const res = await request(app)
      .post(`${API_V1_PREFIX}/echo`)
      .set("Content-Type", "application/json")
      .send("{ not json");

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("MALFORMED_BODY");
  });

  it("routes an async throw to the handler instead of hanging the request", async () => {
    const res = await request(app).get(`${API_V1_PREFIX}/forbidden`);

    expect(res.status).toBe(403);
  });
});

describe("fallback", () => {
  it("answers an unmatched path with the shared 404 envelope", async () => {
    const res = await request(app).get("/nowhere");

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
  });
});
