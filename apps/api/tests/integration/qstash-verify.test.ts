import express, { type Express } from "express";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../../src/api/app.js";
import { qstashVerifyMiddleware } from "../../src/api/middlewares/qstash-verify.js";
import { internalJobErrorHandler } from "../../src/api/middlewares/errors/index.js";
import { requestContext } from "../../src/api/middlewares/request-context.js";
import { jobRoute } from "../../src/api/routes/internal/job-route.js";
import { committed } from "../../src/lib/job-outcome.js";
import { env } from "../../src/config/env.js";
import { INTERNAL_JOBS_PREFIX } from "../../src/config/constants.js";
import { signLikeQStash } from "../helpers/qstash-signature.js";

const PROBE_PATH = `${INTERNAL_JOBS_PREFIX}/probe`;
const PROBE_URL = `${env.APP_BASE_URL}${PROBE_PATH}`;
const BODY = JSON.stringify({ campaignId: "c-1", chunkId: "k-1" });

/** The real middleware and error handler, around a probe route. */
function probeApp(): Express {
  const app = express();
  app.use(requestContext);
  app.use(INTERNAL_JOBS_PREFIX, express.raw({ type: "*/*", limit: "1mb" }), (req, _res, next) => {
    if (Buffer.isBuffer(req.body)) req.rawBody = req.body;
    next();
  });
  app.use(INTERNAL_JOBS_PREFIX, qstashVerifyMiddleware);
  app.post(PROBE_PATH, jobRoute(async () => committed({ probe: true })));
  app.use(INTERNAL_JOBS_PREFIX, internalJobErrorHandler);
  return app;
}

const app = probeApp();

const post = (signature: string, body = BODY) =>
  request(app).post(PROBE_PATH).set("Content-Type", "application/json").set("Upstash-Signature", signature).send(body);

describe("QStash signature verification", () => {
  it("accepts a signature made with the CURRENT signing key", async () => {
    const sig = signLikeQStash({ signingKey: env.QSTASH_CURRENT_SIGNING_KEY, url: PROBE_URL, body: BODY });

    const res = await post(sig);

    expect(res.status).toBe(200);
    expect(res.body.result).toBe("committed");
  });

  it("accepts a signature made with the NEXT signing key, which is what makes key rotation zero-downtime", async () => {
    const sig = signLikeQStash({ signingKey: env.QSTASH_NEXT_SIGNING_KEY, url: PROBE_URL, body: BODY });

    const res = await post(sig);

    expect(res.status).toBe(200);
  });

  it("rejects a request with no signature at all", async () => {
    const res = await request(app).post(PROBE_PATH).set("Content-Type", "application/json").send(BODY);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHORIZED");
  });

  it("rejects a body altered after signing", async () => {
    const sig = signLikeQStash({ signingKey: env.QSTASH_CURRENT_SIGNING_KEY, url: PROBE_URL, body: BODY });

    const res = await post(sig, `${BODY} `);

    expect(res.status).toBe(401);
  });

  it("rejects a signature made with an unrelated key", async () => {
    const sig = signLikeQStash({ signingKey: "some_other_key_entirely", url: PROBE_URL, body: BODY });

    const res = await post(sig);

    expect(res.status).toBe(401);
  });

  it("rejects a valid signature issued for a DIFFERENT url, so one endpoint's token cannot be replayed at another", async () => {
    const sig = signLikeQStash({
      signingKey: env.QSTASH_CURRENT_SIGNING_KEY,
      url: `${env.APP_BASE_URL}${INTERNAL_JOBS_PREFIX}/somewhere-else`,
      body: BODY,
    });

    const res = await post(sig);

    expect(res.status).toBe(401);
  });

  it("rejects a malformed token", async () => {
    const res = await post("garbage");

    expect(res.status).toBe(401);
  });

  it("rejects an expired signature", async () => {
    const sig = signLikeQStash({
      signingKey: env.QSTASH_CURRENT_SIGNING_KEY,
      url: PROBE_URL,
      body: BODY,
      expiresInSec: -60,
    });

    const res = await post(sig);

    expect(res.status).toBe(401);
  });

  // QStash signatures stay valid for ~5 minutes and ARE replayed on retry.
  // Rejecting repeats here would break QStash's own retry mechanism; duplicate
  // delivery is defended at idempotency layers 2-4 (lease, Resend key, frozen
  // send_set) instead. Asserted so nobody "hardens" this later.
  it("ACCEPTS a replayed signature, because QStash retries resend the same token", async () => {
    const sig = signLikeQStash({ signingKey: env.QSTASH_CURRENT_SIGNING_KEY, url: PROBE_URL, body: BODY });

    const first = await post(sig);
    const second = await post(sig);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
  });
});

describe("wiring in the real app", () => {
  it("guards every /internal/jobs/* path, rejecting unsigned callers before route matching", async () => {
    const real = createApp();

    // 401 rather than 404: an anonymous caller cannot discover which job
    // endpoints exist, and the guard is proven to be mounted in createApp().
    const res = await request(real).post(`${INTERNAL_JOBS_PREFIX}/send-chunk`).send({});

    expect(res.status).toBe(401);
  });
});

// express.raw() with a wildcard content type parses nothing when a request has
// no body, or no Content-Type, so req.rawBody is unset for such a caller. That
// used to raise a plain Error and come back as 500 — a status QStash RETRIES,
// turning junk traffic into repeat traffic. An unsigned or malformed request
// is a 401.
describe("a signature header with nothing to verify", () => {
  it("answers 401, not 500, when the request carries no body at all", async () => {
    const sig = signLikeQStash({ signingKey: env.QSTASH_CURRENT_SIGNING_KEY, url: PROBE_URL, body: BODY });

    const res = await request(app).post(PROBE_PATH).set("Upstash-Signature", sig);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHORIZED");
  });

  // An empty body IS verifiable if the signature was issued for an empty
  // body — only QStash can produce that, so it is accepted. What must not
  // happen is a 500 when the bytes and the signature disagree.
  it("answers 401 for an empty body carrying a signature issued for a real one", async () => {
    const sig = signLikeQStash({ signingKey: env.QSTASH_CURRENT_SIGNING_KEY, url: PROBE_URL, body: BODY });

    const res = await request(app)
      .post(PROBE_PATH)
      .set("Content-Type", "application/json")
      .set("Upstash-Signature", sig)
      .send("");

    expect(res.status).toBe(401);
  });

  it("answers 401 for a body-less request with a garbage signature", async () => {
    const res = await request(app).post(PROBE_PATH).set("Upstash-Signature", "garbage");

    expect(res.status).toBe(401);
  });
});
