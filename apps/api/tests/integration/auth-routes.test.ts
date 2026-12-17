import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/api/app.js";
import { LOGIN_POLICIES } from "../../src/api/middlewares/rate-limiter.js";
import { hashPassword } from "../../src/lib/tokens.js";
import { INVALID_CREDENTIALS } from "../../src/services/auth/session.js";
import { createControlPlaneFixtures, passThrough } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";

/**
 * /api/v1/auth against real Postgres, with the REAL requireAuth (it loads the
 * user row on every request), so login → /me → logout → revoked is exercised
 * end to end.
 */

const available = await databaseAvailable();
const f = createControlPlaneFixtures("auth-routes");
const sql = f.sql;
const PASSWORD = "correct horse battery staple";

/** The main app skips the login limiter so tests cannot throttle each other. */
let app: Express;
/** A second app with the real, default login limiter. */
let limitedApp: Express;

const createdUsers: string[] = [];

async function user(opts: { role?: string; active?: boolean; password?: string | null; email?: string } = {}) {
  const id = randomUUID();
  const email = opts.email ?? `auth-${id.slice(0, 8)}@ecx.test`;
  const hash = opts.password === null ? null : await hashPassword(opts.password ?? PASSWORD);
  await sql`
    insert into users (id, email, full_name, role, password_hash, is_active)
    values (${id}, ${email}, 'Test User', ${opts.role ?? "CHAIRPERSON"}, ${hash}, ${opts.active ?? true})
  `;
  createdUsers.push(id);
  return { id, email };
}

const login = (body: unknown, to: Express = app) => request(to).post("/api/v1/auth/login").send(body as object);
const me = (token?: string) => {
  const req = request(app).get("/api/v1/auth/me");
  return token ? req.set("authorization", `Bearer ${token}`) : req;
};
const logout = (token?: string) => {
  const req = request(app).post("/api/v1/auth/logout");
  return token ? req.set("authorization", `Bearer ${token}`) : req;
};

describe.skipIf(!available)("auth routes", () => {
  beforeAll(() => {
    const { deps } = f.harness();
    app = createApp({ v1: { deps, loginLimiter: [passThrough] } });
    limitedApp = createApp({ v1: { deps } });
  });

  afterAll(async () => {
    if (createdUsers.length > 0) await sql`delete from users where id in ${sql(createdUsers)}`;
    await f.teardown();
  });

  describe("POST /auth/login", () => {
    it("issues a bearer token that the API accepts, and records the login", async () => {
      const u = await user({ role: "TRACK_LEAD" });

      const res = await login({ email: u.email, password: PASSWORD });

      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body).toMatchObject({
        tokenType: "Bearer",
        expiresIn: 8 * 60 * 60,
        user: { id: u.id, email: u.email, fullName: "Test User", role: "TRACK_LEAD", trackIds: [] },
      });
      expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now());
      expect(res.body.user).not.toHaveProperty("passwordHash");
      expect(res.body.user).not.toHaveProperty("tokenVersion");

      const who = await me(res.body.accessToken);
      expect(who.status).toBe(200);
      expect(who.body.user.id).toBe(u.id);

      const [row] = await sql<{ last_login_at: Date | null }[]>`select last_login_at from users where id = ${u.id}`;
      expect(row!.last_login_at).not.toBeNull();
    });

    it("matches the email case-insensitively and ignores surrounding whitespace", async () => {
      const u = await user();
      const res = await login({ email: `  ${u.email.toUpperCase()} `, password: PASSWORD });

      expect(res.status).toBe(200);
      expect(res.body.user.id).toBe(u.id);
    });

    // Every failure must look identical, or the endpoint tells an attacker
    // which addresses have accounts (and which are disabled).
    it("answers every kind of failed login with the same 401", async () => {
      const wrongPassword = await user();
      const inactive = await user({ active: false });
      const noPassword = await user({ password: null });

      const attempts = [
        { email: `nobody-${randomUUID().slice(0, 8)}@ecx.test`, password: PASSWORD },
        { email: wrongPassword.email, password: "wrong password" },
        { email: inactive.email, password: PASSWORD },
        { email: noPassword.email, password: PASSWORD },
      ];

      const errors: unknown[] = [];
      for (const body of attempts) {
        const res = await login(body);
        expect(res.status, body.email).toBe(401);
        errors.push(res.body.error);
      }
      expect(errors.every((e) => JSON.stringify(e) === JSON.stringify(errors[0]))).toBe(true);
      expect(errors[0]).toEqual({ code: "UNAUTHORIZED", message: INVALID_CREDENTIALS });

      const [row] = await sql<{ last_login_at: Date | null }[]>`select last_login_at from users where id = ${inactive.id}`;
      expect(row!.last_login_at).toBeNull();
    });

    it("rejects malformed bodies with 400", async () => {
      const u = await user();
      const bad = [
        {},
        { email: u.email },
        { password: PASSWORD },
        { email: u.email, password: "" },
        { email: u.email, password: PASSWORD, role: "ADMIN" },
        { email: u.email, password: "x".repeat(1025) },
      ];
      for (const body of bad) {
        expect((await login(body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
      }
    });

    it("is rate-limited per email and IP by default", async () => {
      const u = await user();
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) {
        statuses.push((await login({ email: u.email, password: "wrong password" }, limitedApp)).status);
      }

      expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401));
      expect(statuses[10]).toBe(429);

      const blocked = await login({ email: u.email, password: PASSWORD }, limitedApp);
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    });

    // X-RateLimit-Remaining reports the per-email bucket (mounted last), so it
    // shows directly whether a login was counted against the account.
    it("counts only failed logins against the per-email bucket", async () => {
      const u = await user();
      const full = String(LOGIN_POLICIES.email.limit);

      for (let i = 0; i < 3; i++) {
        const ok = await login({ email: u.email, password: PASSWORD }, limitedApp);
        expect(ok.status).toBe(200);
        expect(ok.headers["x-ratelimit-remaining"]).toBe(full);
      }

      const failed = await login({ email: u.email, password: "wrong password" }, limitedApp);
      expect(failed.status).toBe(401);
      expect(failed.headers["x-ratelimit-remaining"]).toBe(String(LOGIN_POLICIES.email.limit - 1));
    });
  });

  describe("GET /auth/me", () => {
    it("requires a valid bearer token", async () => {
      expect((await me()).status).toBe(401);
      expect((await me("not-a-token")).status).toBe(401);
    });

    it("reflects the account as it is now, not as it was at login", async () => {
      const u = await user({ role: "CHAIRPERSON" });
      const { accessToken } = (await login({ email: u.email, password: PASSWORD })).body;

      await sql`update users set role = 'ADMIN' where id = ${u.id}`;
      expect((await me(accessToken)).body.user.role).toBe("ADMIN");

      await sql`update users set is_active = false where id = ${u.id}`;
      expect((await me(accessToken)).status).toBe(401);
    });
  });

  describe("POST /auth/logout", () => {
    it("revokes every session the user holds", async () => {
      const u = await user();
      const first = (await login({ email: u.email, password: PASSWORD })).body.accessToken;
      const second = (await login({ email: u.email, password: PASSWORD })).body.accessToken;

      const res = await logout(first);
      expect(res.status).toBe(204);

      for (const token of [first, second]) {
        const after = await me(token);
        expect(after.status).toBe(401);
        expect(after.body.error.message).toBe("Session has been revoked");
      }

      const fresh = (await login({ email: u.email, password: PASSWORD })).body.accessToken;
      expect((await me(fresh)).status).toBe(200);
    });

    it("requires a valid bearer token", async () => {
      expect((await logout()).status).toBe(401);
    });
  });
});
