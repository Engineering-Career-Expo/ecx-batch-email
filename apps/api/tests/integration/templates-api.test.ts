import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTemplate, getCatalogTemplate } from "../../src/services/templates/index.js";
import { createControlPlaneFixtures } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";

/**
 * GET /templates, GET /templates/:id and POST /templates/:id/preview against
 * real Postgres.
 *
 * templates is shared with files running in parallel (each inserts its own
 * PUBLISHED template), so list assertions only look at this file's ids.
 */

const available = await databaseAvailable();
const f = createControlPlaneFixtures("tpl");
const { ids } = f;
const sql = f.sql;
const PATH = "/api/v1/templates";

type Who = "admin" | "lead" | "chair";
let app: Express;

const as = (who: Who) => ({
  get: (path: string, query: Record<string, string> = {}) =>
    request(app).get(path).query(query).set("authorization", f.bearer(who)),
  post: (path: string, body: unknown) => request(app).post(path).set("authorization", f.bearer(who)).send(body as object),
});

const interview = getCatalogTemplate("interview-invitation")!;
const own: Record<"catalogCopy" | "trackA" | "trackB" | "draft" | "noVersion", string> = {
  catalogCopy: randomUUID(),
  trackA: randomUUID(),
  trackB: randomUUID(),
  draft: randomUUID(),
  noVersion: randomUUID(),
};

async function insertTemplate(
  id: string,
  opts: {
    name: string;
    status?: string;
    trackId?: string | null;
    version?: { subject: string; html: string; schema?: unknown } | null;
  }
) {
  await sql`
    insert into templates (id, name, subject, mjml_content, status, track_id)
    values (${id}, ${opts.name}, 'Subject', '<mj-section></mj-section>', ${opts.status ?? "PUBLISHED"}, ${opts.trackId ?? null})
  `;
  if (opts.version) {
    await sql`
      insert into template_versions (template_id, version_number, subject, mjml_content, compiled_html, variables_schema)
      values (${id}, 1, ${opts.version.subject}, '<mj-section></mj-section>', ${opts.version.html},
              ${opts.version.schema === undefined ? null : sql.json(opts.version.schema as never)})
    `;
  }
}

const ownIds = (items: { id: string }[]) =>
  items.map((t) => t.id).filter((id) => [...Object.values(own), ids.template].includes(id));

describe.skipIf(!available)("templates API", () => {
  beforeAll(async () => {
    await f.setup();
    ({ app } = f.harness());

    // A copy of a catalog template, stored the way the seed stores it.
    const compiled = compileTemplate(interview);
    await insertTemplate(own.catalogCopy, {
      name: `tpl catalog copy ${own.catalogCopy.slice(0, 8)}`,
      version: {
        subject: compiled.subject,
        html: compiled.compiledHtml,
        schema: { slug: interview.slug, variables: compiled.variables, requiredVariables: interview.requiredVariables },
      },
    });

    // Track-specific, compiled through the master layout so it carries the brand colour.
    const branded = compileTemplate({
      subject: "Track news, {{first_name}}",
      bodyMjml: "<mj-section><mj-column><mj-text>Hi {{first_name}}</mj-text></mj-column></mj-section>",
    });
    for (const [key, trackId] of [["trackA", ids.trackA], ["trackB", ids.trackB]] as const) {
      await insertTemplate(own[key], {
        name: `tpl ${key} ${own[key].slice(0, 8)}`,
        trackId,
        version: { subject: branded.subject, html: branded.compiledHtml, schema: { variables: [], requiredVariables: [] } },
      });
    }

    await insertTemplate(own.draft, {
      name: `tpl draft ${own.draft.slice(0, 8)}`,
      status: "DRAFT",
      version: { subject: "Hi", html: "<p>Hi</p>" },
    });
    await insertTemplate(own.noVersion, { name: `tpl no version ${own.noVersion.slice(0, 8)}`, version: null });
  });

  afterAll(async () => {
    await sql`delete from templates where id in ${sql(Object.values(own))}`;
    await f.teardown();
  });

  describe("access", () => {
    it("requires a bearer token on every route", async () => {
      expect((await request(app).get(PATH)).status).toBe(401);
      expect((await request(app).get(`${PATH}/${own.catalogCopy}`)).status).toBe(401);
      expect((await request(app).post(`${PATH}/${own.catalogCopy}/preview`).send({})).status).toBe(401);
    });

    it("validates the id and rejects unknown query keys", async () => {
      expect((await as("admin").get(`${PATH}/not-a-uuid`)).status).toBe(400);
      expect((await as("admin").post(`${PATH}/not-a-uuid/preview`, {})).status).toBe(400);
      expect((await as("admin").get(PATH, { sort: "name" })).status).toBe(400);
      expect((await as("admin").get(PATH, { status: "LIVE" })).status).toBe(400);
    });

    it("returns 404 for an unknown template", async () => {
      expect((await as("admin").get(`${PATH}/${randomUUID()}`)).status).toBe(404);
    });
  });

  describe("GET /templates", () => {
    it("lists PUBLISHED templates by default, for every role", async () => {
      for (const who of ["admin", "chair"] as const) {
        const res = await as(who).get(PATH);
        expect(res.status, who).toBe(200);
        expect(new Set(ownIds(res.body.items)), who).toEqual(
          new Set([ids.template, own.catalogCopy, own.trackA, own.trackB, own.noVersion])
        );
      }
    });

    it("shows a TRACK_LEAD template-wide templates and their own track's, never another track's", async () => {
      const res = await as("lead").get(PATH);

      expect(res.status).toBe(200);
      expect(new Set(ownIds(res.body.items))).toEqual(new Set([ids.template, own.catalogCopy, own.trackA, own.noVersion]));
      expect((await as("lead").get(`${PATH}/${own.trackB}`)).status).toBe(404);
    });

    it("narrows to what a campaign on one track can use", async () => {
      const res = await as("admin").get(PATH, { trackId: ids.trackB });

      expect(new Set(ownIds(res.body.items))).toEqual(new Set([ids.template, own.catalogCopy, own.trackB, own.noVersion]));
    });

    it("refuses a lead asking for another track's templates", async () => {
      expect((await as("lead").get(PATH, { trackId: ids.trackB })).status).toBe(403);
    });

    it("filters by status", async () => {
      const res = await as("admin").get(PATH, { status: "DRAFT" });

      expect(ownIds(res.body.items)).toEqual([own.draft]);
    });

    it("pins the highest version, and reports a template without one as unusable", async () => {
      const items = (await as("admin").get(PATH)).body.items as { id: string; latestVersion: unknown }[];

      expect(items.find((t) => t.id === ids.template)?.latestVersion).toMatchObject({ id: ids.v2, versionNumber: 2 });
      expect(items.find((t) => t.id === own.noVersion)?.latestVersion).toBeNull();
    });
  });

  describe("GET /templates/:id", () => {
    it("returns a catalog template with its slug, description and required variables", async () => {
      const res = await as("lead").get(`${PATH}/${own.catalogCopy}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: own.catalogCopy,
        slug: "interview-invitation",
        description: interview.description,
        trackId: null,
        status: "PUBLISHED",
        latestVersion: { versionNumber: 1, requiredVariables: interview.requiredVariables },
      });
      expect(res.body.latestVersion.variables).toEqual(expect.arrayContaining(interview.requiredVariables));
    });

    it("returns nulls, not errors, for a template not from the catalog", async () => {
      const res = await as("admin").get(`${PATH}/${ids.template}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ slug: null, description: null, latestVersion: { requiredVariables: [] } });
    });
  });

  describe("POST /templates/:id/preview", () => {
    const preview = (id: string, body: unknown = {}, who: Who = "admin") => as(who).post(`${PATH}/${id}/preview`, body);

    it("renders a catalog template with its own sample data when none is given", async () => {
      const res = await preview(own.catalogCopy);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ templateId: own.catalogCopy, missingVariables: [], sampleData: interview.sampleData });
      expect(res.body.subject).not.toContain("{{");
      expect(res.body.html).toContain("<html");
      expect(res.body.html).toContain(String(interview.sampleData.meet_url));
      expect(res.body.text.length).toBeGreaterThan(0);
    });

    it("greets the given recipient by first name and reports required fields left blank", async () => {
      const res = await preview(own.catalogCopy, {
        sampleData: { interview_at: "2026-12-20T10:00:00+01:00", meet_url: "  " },
        recipient: { fullName: "Adaeze Okafor" },
      });

      expect(res.status).toBe(200);
      expect(res.body.html).toContain("Adaeze");
      expect(res.body.missingVariables).toEqual(["meet_url"]);
    });

    it("applies the template's own track branding by default", async () => {
      const res = await preview(own.trackA);

      expect(res.status).toBe(200);
      expect(res.body.html.toLowerCase()).toContain("#112233");
    });

    it("applies a chosen track's branding to a template-wide template", async () => {
      const res = await preview(own.catalogCopy, { trackId: ids.trackB });

      expect(res.status).toBe(200);
      expect(res.body.html.toLowerCase()).toContain("#445566");
    });

    it("refuses to brand a track template as another track", async () => {
      const res = await preview(own.trackA, { trackId: ids.trackB });

      expect(res.status).toBe(400);
      expect(res.body.error.details).toMatchObject({ reason: "TEMPLATE_TRACK_MISMATCH" });
    });

    it("refuses a lead branding with a track they are not on, and hides other tracks' templates", async () => {
      expect((await preview(own.catalogCopy, { trackId: ids.trackB }, "lead")).status).toBe(403);
      expect((await preview(own.trackB, {}, "lead")).status).toBe(404);
      expect((await preview(own.trackA, {}, "lead")).status).toBe(200);
    });

    it("rejects an unknown track", async () => {
      const res = await preview(own.catalogCopy, { trackId: randomUUID() });

      expect(res.status).toBe(400);
      expect(res.body.error.details).toMatchObject({ reason: "TRACK_NOT_FOUND" });
    });

    it("rejects a template with no version", async () => {
      const res = await preview(own.noVersion);

      expect(res.status).toBe(400);
      expect(res.body.error.details).toMatchObject({ reason: "TEMPLATE_HAS_NO_VERSION" });
    });

    it("validates the body strictly and caps the sample data", async () => {
      expect((await preview(own.catalogCopy, { extra: true })).status).toBe(400);
      expect((await preview(own.catalogCopy, { sampleData: { nested: { a: 1 } } })).status).toBe(400);
      expect((await preview(own.catalogCopy, { recipient: { email: "not-an-email" } })).status).toBe(400);

      const tooMany = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${i}`, "v"]));
      expect((await preview(own.catalogCopy, { sampleData: tooMany })).status).toBe(400);
    });

    it("escapes HTML in sample data", async () => {
      const res = await preview(own.catalogCopy, {
        sampleData: { ...interview.sampleData },
        recipient: { fullName: "<script>alert(1)</script> Okafor" },
      });

      expect(res.status).toBe(200);
      expect(res.body.html).not.toContain("<script>alert(1)</script>");
    });
  });
});
