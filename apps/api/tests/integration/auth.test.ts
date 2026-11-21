import express, { type Express } from "express";
import { describe, expect, it } from "vitest";
import request from "supertest";
import {
  type AuthPrincipal,
  authorize,
  createRequireAuth,
  requireRole,
  requireTrackScope,
} from "../../src/api/middlewares/auth.js";
import { publicErrorHandler } from "../../src/api/middlewares/errors/index.js";
import { requestContext } from "../../src/api/middlewares/request-context.js";
import { signAccessToken } from "../../src/lib/tokens.js";

const TRACK_SOFTWARE = "11111111-1111-4111-8111-111111111111";
const TRACK_ROBOTICS = "22222222-2222-4222-8222-222222222222";

const principals: Record<string, AuthPrincipal> = {
  admin: {
    id: "a-1", email: "admin@ecx.test", fullName: "Ada Admin",
    role: "ADMIN", trackIds: [], tokenVersion: 0, isActive: true,
  },
  chair: {
    id: "c-1", email: "chair@ecx.test", fullName: "Chi Chair",
    role: "CHAIRPERSON", trackIds: [], tokenVersion: 0, isActive: true,
  },
  lead: {
    id: "l-1", email: "lead@ecx.test", fullName: "Lee Lead",
    role: "TRACK_LEAD", trackIds: [TRACK_SOFTWARE], tokenVersion: 3, isActive: true,
  },
  // A chairperson whose row happens to carry a track list: leftover data from
  // a promotion, not a restriction. See isWithinTrackScope.
  chairScoped: {
    id: "c-2", email: "chair2@ecx.test", fullName: "Cho Chair",
    role: "CHAIRPERSON", trackIds: [TRACK_SOFTWARE], tokenVersion: 0, isActive: true,
  },
  deactivated: {
    id: "d-1", email: "gone@ecx.test", fullName: "Dee Parted",
    role: "CHAIRPERSON", trackIds: [], tokenVersion: 0, isActive: false,
  },
};

// Injected in place of the database, so authorization is testable on its own.
const loadUser = async (id: string): Promise<AuthPrincipal | null> =>
  Object.values(principals).find((p) => p.id === id) ?? null;

const requireAuth = createRequireAuth(loadUser);

function app(): Express {
  const a = express();
  a.use(requestContext);
  a.use(express.json());

  a.get("/me", requireAuth, (req, res) => res.json({ id: req.user?.id, role: req.user?.role }));

  a.delete("/suppression/:id", requireAuth, requireRole("suppression:remove"), (_req, res) =>
    res.json({ removed: true })
  );

  a.post("/campaigns/:id/dispatch", requireAuth, ...authorize("campaign:dispatch", (req) =>
    // Stands in for a campaign lookup: ?track=<id>, or absent for an untracked campaign.
    (typeof req.query.track === "string" ? req.query.track : null)
  ), (_req, res) => res.json({ dispatched: true }));

  a.patch("/campaigns/:id", requireAuth, ...authorize("campaign:write", (req) =>
    (typeof req.query.track === "string" ? req.query.track : null)
  ), (_req, res) => res.json({ updated: true }));

  a.get("/templates", requireAuth, requireRole("template:read"), (_req, res) => res.json({ ok: true }));

  // Deliberately unauthenticated, standing in for the unsubscribe and webhook
  // routes that live under /api/v1 but are exempt from bearer auth.
  a.get("/public", (_req, res) => res.json({ ok: true }));

  a.use(publicErrorHandler);
  return a;
}

const server = app();
const tokenFor = (key: keyof typeof principals, overrides?: { tv?: number }) =>
  signAccessToken({ sub: principals[key]!.id, tv: overrides?.tv ?? principals[key]!.tokenVersion });

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

describe("requireAuth", () => {
  it("rejects a request with no bearer token", async () => {
    const res = await request(server).get("/me");

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHORIZED");
  });

  it("rejects a malformed or non-bearer authorization header", async () => {
    expect((await request(server).get("/me").set({ Authorization: "Basic abc" })).status).toBe(401);
    expect((await request(server).get("/me").set({ Authorization: "Bearer" })).status).toBe(401);
    expect((await request(server).get("/me").set({ Authorization: "Bearer not.a.jwt" })).status).toBe(401);
  });

  it("admits a valid token and attaches the user", async () => {
    const res = await request(server).get("/me").set(auth(await tokenFor("lead")));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: "l-1", role: "TRACK_LEAD" });
  });

  // Revocation: incrementing users.token_version invalidates every token at
  // once, which is the whole reason there is no api_tokens table.
  it("rejects a token whose token_version is stale, so revocation is instant", async () => {
    const stale = await tokenFor("lead", { tv: 2 }); // the row is at 3

    const res = await request(server).get("/me").set(auth(stale));

    expect(res.status).toBe(401);
    expect(res.body.error.message).toMatch(/revoked/i);
  });

  it("rejects a deactivated account even with a perfectly valid token", async () => {
    const res = await request(server).get("/me").set(auth(await tokenFor("deactivated")));

    expect(res.status).toBe(401);
    expect(res.body.error.message).toMatch(/deactivated/i);
  });

  it("rejects a token for a user that no longer exists", async () => {
    const res = await request(server).get("/me").set(auth(await signAccessToken({ sub: "ghost", tv: 0 })));

    expect(res.status).toBe(401);
  });

  it("leaves genuinely public routes alone", async () => {
    expect((await request(server).get("/public")).status).toBe(200);
  });
});

describe("requireRole", () => {
  it("permits ADMIN to remove a suppression row", async () => {
    const res = await request(server).delete("/suppression/x").set(auth(await tokenFor("admin")));

    expect(res.status).toBe(200);
  });

  // "only ADMIN may remove suppression rows" — DATABASE_SCHEMA.md s2.
  it("refuses CHAIRPERSON, the next most privileged role, from removing one", async () => {
    const res = await request(server).delete("/suppression/x").set(auth(await tokenFor("chair")));

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  it("refuses TRACK_LEAD too", async () => {
    const res = await request(server).delete("/suppression/x").set(auth(await tokenFor("lead")));

    expect(res.status).toBe(403);
  });

  it("allows every role to read the template catalog", async () => {
    for (const who of ["admin", "chair", "lead"] as const) {
      const res = await request(server).get("/templates").set(auth(await tokenFor(who)));
      expect(res.status).toBe(200);
    }
  });
});

describe("requireTrackScope", () => {
  it("lets a track lead dispatch their own track", async () => {
    const res = await request(server)
      .post(`/campaigns/1/dispatch?track=${TRACK_SOFTWARE}`)
      .set(auth(await tokenFor("lead")));

    expect(res.status).toBe(200);
  });

  it("stops a track lead dispatching another track's campaign", async () => {
    const res = await request(server)
      .post(`/campaigns/1/dispatch?track=${TRACK_ROBOTICS}`)
      .set(auth(await tokenFor("lead")));

    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/track/i);
  });

  // campaigns.track_id is nullable. An untracked campaign is cross-cutting, so
  // a track lead has no claim to it; defaulting the other way would hand every
  // untracked campaign to every lead.
  it("denies a track lead on an untracked campaign, and allows the chairperson", async () => {
    const denied = await request(server).post("/campaigns/1/dispatch").set(auth(await tokenFor("lead")));
    expect(denied.status).toBe(403);

    const allowed = await request(server).post("/campaigns/1/dispatch").set(auth(await tokenFor("chair")));
    expect(allowed.status).toBe(200);
  });

  // Empty track_ids on ADMIN/CHAIRPERSON means "all tracks", not "no tracks".
  it("treats an empty track list on a chairperson as all tracks", async () => {
    const res = await request(server)
      .post(`/campaigns/1/dispatch?track=${TRACK_ROBOTICS}`)
      .set(auth(await tokenFor("chair")));

    expect(res.status).toBe(200);
  });
});

describe("authorize", () => {
  // The failure this pins: authorize() used to return the role check ALONE
  // when no resolver was passed, so a TRACK_LEAD — who holds campaign:write
  // and campaign:dispatch in the matrix — passed for every track's campaigns
  // while the rule still said trackScoped. Nothing at runtime reported it.
  it("refuses to mount a track-scoped permission without a resolver", () => {
    for (const permission of ["campaign:write", "campaign:dispatch", "campaign:control", "upload:create"] as const) {
      expect(() => authorize(permission)).toThrow(/track-scoped/);
    }
  });

  it("mounts an unscoped permission without a resolver, because there is nothing to scope", () => {
    expect(() => authorize("suppression:read")).not.toThrow();
    expect(() => authorize("template:read")).not.toThrow();
    expect(() => authorize("admin:killswitch")).not.toThrow();
  });

  it("gives a TRACK_LEAD 403 on a campaign in another track, through authorize", async () => {
    const own = await request(server)
      .patch(`/campaigns/1?track=${TRACK_SOFTWARE}`)
      .set(auth(await tokenFor("lead")));
    expect(own.status).toBe(200);

    const other = await request(server)
      .patch(`/campaigns/1?track=${TRACK_ROBOTICS}`)
      .set(auth(await tokenFor("lead")));

    expect(other.status).toBe(403);
    expect(other.body.error.code).toBe("FORBIDDEN");
  });

  it("gives a TRACK_LEAD 403 on a campaign in another track for every track-scoped campaign permission", async () => {
    const dispatched = await request(server)
      .post(`/campaigns/1/dispatch?track=${TRACK_ROBOTICS}`)
      .set(auth(await tokenFor("lead")));

    expect(dispatched.status).toBe(403);
  });
});

describe("track scope on ADMIN and CHAIRPERSON", () => {
  // DATABASE_SCHEMA.md s3.1 ("empty on CHAIRPERSON/ADMIN means all tracks")
  // read strictly only says what an EMPTY list means. The decision recorded
  // here is that those two roles are never track-limited at all, so a
  // populated list is leftover data rather than a policy. If that ever
  // changes, this is the test to change.
  it("ignores a populated track list on a chairperson, who covers every track", async () => {
    const res = await request(server)
      .patch(`/campaigns/1?track=${TRACK_ROBOTICS}`)
      .set(auth(await tokenFor("chairScoped")));

    expect(res.status).toBe(200);
  });

  it("lets a chairperson with a populated track list act on an untracked campaign too", async () => {
    const res = await request(server).post("/campaigns/1/dispatch").set(auth(await tokenFor("chairScoped")));

    expect(res.status).toBe(200);
  });
});
