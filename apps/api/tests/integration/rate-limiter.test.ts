import express, { type Express, type Request } from "express";
import { describe, expect, it } from "vitest";
import request from "supertest";
import {
  DISPATCH_POLICY,
  LOGIN_POLICIES,
  createRateLimiter,
  loginEmailIpKey,
  loginEmailKey,
} from "../../src/api/middlewares/rate-limiter.js";
import { publicErrorHandler } from "../../src/api/middlewares/errors/index.js";
import { requestContext } from "../../src/api/middlewares/request-context.js";
import { type RateLimitBackend, memoryBackend } from "../../src/lib/rate-limit-backend.js";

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

// The two login buckets, mounted the way the route will mount them: the tight
// email+IP bucket first, then the looser account-wide one.
function loginApp(emailIpLimit: number, emailLimit: number): Express {
  const emailIp = { name: `t-ip-${Math.random()}`, limit: emailIpLimit, windowSeconds: 60 };
  const account = { name: `t-acct-${Math.random()}`, limit: emailLimit, windowSeconds: 60 };
  const app = express();
  // So X-Forwarded-For stands in for a rotating source address, as it does in
  // app.ts (trust proxy 1).
  app.set("trust proxy", true);
  app.use(requestContext);
  app.use(express.json());
  app.post(
    "/login",
    createRateLimiter({ ...emailIp, keyBy: loginEmailIpKey, backend: memoryBackend(emailIp) }),
    createRateLimiter({ ...account, keyBy: loginEmailKey, backend: memoryBackend(account) }),
    (_req, res) => res.json({ ok: true })
  );
  app.use(publicErrorHandler);
  return app;
}

const attempt = (app: Express, email: string, ip: string) =>
  request(app).post("/login").set("X-Forwarded-For", ip).send({ email });

const fakeReq = (ip: string, email: string) => ({ ip, body: { email } }) as unknown as Request;

describe("login throttling", () => {
  // The hole this closes: the email+IP bucket is per source address, so an
  // attacker with a fresh IP for each guess opens a fresh bucket each time and
  // guesses one account without limit. The account-wide bucket is the cap.
  it("caps guesses against one account however many IPs they come from", async () => {
    const app = loginApp(2, 3);

    for (const ip of ["9.0.0.1", "9.0.0.2", "9.0.0.3"]) {
      expect((await attempt(app, "ada@ecx.test", ip)).status).toBe(200);
    }

    const fourth = await attempt(app, "ada@ecx.test", "9.0.0.4");

    expect(fourth.status).toBe(429);
    expect(fourth.body.error.code).toBe("RATE_LIMITED");
  });

  it("stops a single-source flood at the tighter bucket, leaving the account budget alone", async () => {
    const app = loginApp(2, 10);

    for (let i = 0; i < 2; i++) {
      expect((await attempt(app, "ada@ecx.test", "9.1.0.1")).status).toBe(200);
    }
    expect((await attempt(app, "ada@ecx.test", "9.1.0.1")).status).toBe(429);

    // The same person from another network still gets in: the rejections above
    // never reached the account bucket.
    expect((await attempt(app, "ada@ecx.test", "9.1.0.2")).status).toBe(200);
  });

  it("keeps the account ceiling per account rather than global", async () => {
    const app = loginApp(2, 2);

    for (const ip of ["9.2.0.1", "9.2.0.2"]) {
      expect((await attempt(app, "ada@ecx.test", ip)).status).toBe(200);
    }
    expect((await attempt(app, "ada@ecx.test", "9.2.0.3")).status).toBe(429);

    // Nobody else is locked out by one account being hammered.
    expect((await attempt(app, "chi@ecx.test", "9.2.0.4")).status).toBe(200);
  });

  it("derives the account key from the address alone, so changing IP cannot dodge it", () => {
    expect(loginEmailKey(fakeReq("1.1.1.1", "  Ada@ECX.test "))).toBe("ada@ecx.test");
    expect(loginEmailKey(fakeReq("1.1.1.1", "ada@ecx.test"))).toBe(loginEmailKey(fakeReq("2.2.2.2", "ada@ecx.test")));

    // While the tighter bucket stays per source address, which is what keeps
    // one office NAT from sharing a single budget.
    expect(loginEmailIpKey(fakeReq("1.1.1.1", "ada@ecx.test"))).not.toBe(
      loginEmailIpKey(fakeReq("2.2.2.2", "ada@ecx.test"))
    );
  });

  it("ships an account bucket loose enough that an ordinary user never meets it", () => {
    expect(LOGIN_POLICIES.email.limit).toBeGreaterThan(LOGIN_POLICIES.emailAndIp.limit);
    expect(LOGIN_POLICIES.email.windowSeconds).toBeGreaterThan(LOGIN_POLICIES.emailAndIp.windowSeconds);
    // Separate namespaces, or the two would share one bucket.
    expect(LOGIN_POLICIES.email.name).not.toBe(LOGIN_POLICIES.emailAndIp.name);
  });
});

// Stands in for an Upstash outage: the backend itself fails, which is a
// different thing from the caller being over the limit.
const brokenBackend = (): RateLimitBackend => ({
  kind: "memory",
  check: async () => {
    throw new Error("redis unreachable");
  },
});

function appWithBackend(backend: RateLimitBackend, failOpen?: boolean, limit = 1): Express {
  const policy = { name: `t-fail-${Math.random()}`, limit, windowSeconds: 60 };
  const app = express();
  app.use(requestContext);
  app.use(express.json());
  app.post("/go", createRateLimiter({ ...policy, keyBy: () => "one-bucket", backend, failOpen }), (_req, res) =>
    res.json({ ok: true })
  );
  app.use(publicErrorHandler);
  return app;
}

describe("backend failure", () => {
  it("fails closed by default, so a broken limiter is loud rather than silent", async () => {
    const res = await request(appWithBackend(brokenBackend())).post("/go").send({});

    expect(res.status).toBe(500);
  });

  // Divine's request: an Upstash outage must not block a broadcast.
  it("lets the request through when failOpen is set", async () => {
    const app = appWithBackend(brokenBackend(), true);

    for (let i = 0; i < 3; i++) {
      expect((await request(app).post("/go").send({})).status).toBe(200);
    }
  });

  // The fail-open catch sits on the backend call, not around the whole chain,
  // so it must not swallow the 429 the limiter itself raises.
  it("still enforces the limit with failOpen set and a working backend", async () => {
    const policy = { name: `t-open-${Math.random()}`, limit: 2, windowSeconds: 60 };
    const app = express();
    app.use(requestContext);
    app.use(express.json());
    app.post(
      "/go",
      createRateLimiter({ ...policy, keyBy: () => "one-bucket", backend: memoryBackend(policy), failOpen: true }),
      (_req, res) => res.json({ ok: true })
    );
    app.use(publicErrorHandler);

    for (let i = 0; i < 2; i++) {
      expect((await request(app).post("/go").send({})).status).toBe(200);
    }
    const blocked = await request(app).post("/go").send({});

    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("RATE_LIMITED");
  });

  it("ships failOpen on dispatch only, never on the login buckets", () => {
    expect(DISPATCH_POLICY.failOpen).toBe(true);
    expect(LOGIN_POLICIES.emailAndIp).not.toHaveProperty("failOpen");
    expect(LOGIN_POLICIES.email).not.toHaveProperty("failOpen");
  });
});
