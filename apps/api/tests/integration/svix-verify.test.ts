import express, { type Express } from "express";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { Webhook } from "svix";
import { createApp } from "../../src/api/app.js";
import { svixVerifyMiddleware } from "../../src/api/middlewares/svix-verify.js";
import { webhookErrorHandler } from "../../src/api/middlewares/errors/index.js";
import { requestContext } from "../../src/api/middlewares/request-context.js";
import { env } from "../../src/config/env.js";
import { API_V1_PREFIX } from "../../src/config/constants.js";

const WEBHOOKS_PREFIX = `${API_V1_PREFIX}/webhooks`;
const PROBE_PATH = `${WEBHOOKS_PREFIX}/probe`;

const signer = new Webhook(env.RESEND_WEBHOOK_SECRET);
const PAYLOAD = JSON.stringify({
  type: "email.delivered",
  data: { email_id: "re_123", to: ["student@example.com"] },
});

/** Headers exactly as Svix sends them. */
function svixHeaders(opts?: { id?: string; at?: Date; payload?: string; secret?: string }) {
  const id = opts?.id ?? "msg_2abc";
  const at = opts?.at ?? new Date();
  const payload = opts?.payload ?? PAYLOAD;
  const wh = opts?.secret ? new Webhook(opts.secret) : signer;

  return {
    "svix-id": id,
    "svix-timestamp": Math.floor(at.getTime() / 1000).toString(),
    "svix-signature": wh.sign(id, at, payload),
  };
}

function probeApp(): Express {
  const app = express();
  app.use(requestContext);
  app.use(WEBHOOKS_PREFIX, express.raw({ type: "*/*", limit: "1mb" }), (req, _res, next) => {
    if (Buffer.isBuffer(req.body)) req.rawBody = req.body;
    next();
  });
  app.use(WEBHOOKS_PREFIX, svixVerifyMiddleware);
  app.post(PROBE_PATH, (req, res) => res.json({ ok: true, type: (req.body as { type: string }).type }));
  app.use(WEBHOOKS_PREFIX, webhookErrorHandler);
  return app;
}

const app = probeApp();

const post = (headers: Record<string, string>, body = PAYLOAD) =>
  request(app).post(PROBE_PATH).set("Content-Type", "application/json").set(headers).send(body);

describe("Svix signature verification", () => {
  it("accepts a correctly signed event WITHOUT any bearer token", async () => {
    const res = await post(svixHeaders());

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("hands the route a parsed body, since express.json is skipped on this prefix", async () => {
    const res = await post(svixHeaders());

    expect(res.body.type).toBe("email.delivered");
  });

  it("rejects an event with no Svix headers", async () => {
    const res = await request(app).post(PROBE_PATH).set("Content-Type", "application/json").send(PAYLOAD);

    expect(res.status).toBe(400);
    expect(res.body.error.details.missing).toEqual(["svix-id", "svix-timestamp", "svix-signature"]);
  });

  it("rejects an event missing only the signature header", async () => {
    const { "svix-signature": _omitted, ...partial } = svixHeaders();

    const res = await post(partial as Record<string, string>);

    expect(res.status).toBe(400);
  });

  it("rejects a body altered after signing", async () => {
    const res = await post(svixHeaders(), PAYLOAD.replace("delivered", "bounced"));

    expect(res.status).toBe(400);
  });

  // Without this, anyone could forge an email.bounced event and get a real
  // address auto-suppressed.
  it("rejects a signature made with a different secret", async () => {
    const res = await post(svixHeaders({ secret: "whsec_Zm9yZ2VkIHNlY3JldCB2YWx1ZQ==" }));

    expect(res.status).toBe(400);
  });

  it("rejects a signature whose svix-id does not match the one signed", async () => {
    const headers = svixHeaders({ id: "msg_signed" });
    headers["svix-id"] = "msg_claimed";

    const res = await post(headers);

    expect(res.status).toBe(400);
  });

  // The SDK enforces its own ~5 minute tolerance, so no custom replay window.
  it("rejects a replayed event older than the SDK's timestamp tolerance", async () => {
    const longAgo = new Date(Date.now() - 60 * 60 * 1000);

    const res = await post(svixHeaders({ at: longAgo }));

    expect(res.status).toBe(400);
  });

  // Svix legitimately redelivers; duplicate suppression is the webhook_events
  // ledger's job, keyed on svix-id. Rejecting repeats here would drop real
  // redeliveries of events we never processed.
  it("ACCEPTS a redelivery of the same signed event", async () => {
    const headers = svixHeaders();

    expect((await post(headers)).status).toBe(200);
    expect((await post(headers)).status).toBe(200);
  });
});

describe("wiring in the real app", () => {
  it("guards /api/v1/webhooks/* and rejects unsigned callers before route matching", async () => {
    const real = createApp();

    const res = await request(real).post(`${WEBHOOKS_PREFIX}/resend`).send({ type: "email.delivered" });

    // 400 rather than 404: the guard is mounted, and the route is not
    // discoverable without a valid signature.
    expect(res.status).toBe(400);
  });

  it("does not require a bearer token on the webhook prefix", async () => {
    const real = createApp();

    const res = await request(real).post(`${WEBHOOKS_PREFIX}/resend`).send({});

    expect(res.status).not.toBe(401);
  });
});

// express.raw() with a wildcard content type parses nothing for a request with
// no body, or no Content-Type, so req.rawBody is unset. That used to raise a
// plain Error and come back as 500 — the one status Svix REDELIVERS, so junk
// traffic would be retried. An unverifiable payload is a 400.
describe("Svix headers with nothing to verify", () => {
  it("rejects headers with no body as a signature failure, not a 500", async () => {
    const res = await request(app).post(PROBE_PATH).set(svixHeaders());

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("rejects a body sent with no Content-Type, which express.raw leaves unparsed", async () => {
    const res = await request(app).post(PROBE_PATH).set(svixHeaders()).send(PAYLOAD).set("Content-Type", "");

    expect(res.status).toBe(400);
  });
});
