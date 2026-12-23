import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createControlPlaneFixtures } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";

/**
 * GET /api/v1/tracks against real Postgres.
 *
 * tracks is shared with files running in parallel (each fixture inserts its
 * own), so assertions only look at this file's ids.
 */

const available = await databaseAvailable();
const f = createControlPlaneFixtures("trk");
const { ids, principals } = f;
const PATH = "/api/v1/tracks";

type Who = "admin" | "lead" | "chair";
let app: Express;

const list = (who: Who, query: Record<string, string> = {}) =>
  request(app).get(PATH).query(query).set("authorization", f.bearer(who));

const inactive = randomUUID();
const ourIds: string[] = [ids.trackA, ids.trackB, inactive];
const ours = (items: { id: string }[]) => items.filter((t) => ourIds.includes(t.id));

describe.skipIf(!available)("GET /api/v1/tracks", () => {
  beforeAll(async () => {
    await f.setup();
    await f.sql`
      insert into tracks (id, name, slug, brand_primary_color, is_active)
      values (${inactive}, ${`trk retired ${f.run}`}, ${`trk-retired-${f.run}`}, '#778899', false)
    `;
    app = f.harness().app;
  });

  afterAll(async () => {
    await f.sql`delete from tracks where id = ${inactive}`;
    await f.teardown();
  });

  it("requires a bearer token", async () => {
    expect((await request(app).get(PATH)).status).toBe(401);
  });

  it("gives an admin and a chairperson every active track, by name", async () => {
    for (const who of ["admin", "chair"] as const) {
      const res = await list(who);
      expect(res.status).toBe(200);
      expect(ours(res.body.items)).toEqual([
        { id: ids.trackA, name: `trk A ${f.run}`, slug: `trk-a-${f.run}`, brandPrimaryColor: "#112233" },
        { id: ids.trackB, name: `trk B ${f.run}`, slug: `trk-b-${f.run}`, brandPrimaryColor: "#445566" },
      ]);
    }
  });

  it("gives a track lead only their own tracks", async () => {
    const res = await list("lead");
    expect(res.status).toBe(200);
    expect(res.body.items.map((t: { id: string }) => t.id)).toEqual([ids.trackA]);
  });

  it("hides inactive tracks, even from a lead assigned to one", async () => {
    principals.lead.trackIds = [ids.trackA, inactive];
    try {
      expect((await list("lead")).body.items.map((t: { id: string }) => t.id)).toEqual([ids.trackA]);
      expect(ours((await list("admin")).body.items).map((t) => t.id)).not.toContain(inactive);
    } finally {
      principals.lead.trackIds = [ids.trackA];
    }
  });

  it("gives a track lead with no assigned tracks an empty list", async () => {
    principals.lead.trackIds = [];
    try {
      const res = await list("lead");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ items: [] });
    } finally {
      principals.lead.trackIds = [ids.trackA];
    }
  });

  it("rejects unknown query parameters with 400", async () => {
    expect((await list("admin", { trackId: ids.trackA })).status).toBe(400);
  });
});
