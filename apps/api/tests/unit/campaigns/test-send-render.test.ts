import { describe, expect, it } from "vitest";
import { TemplateRenderError } from "../../../src/services/campaigns/ports.js";
import { renderTestEmail } from "../../../src/services/campaigns/test-send.js";
import { TEMPLATE_CATALOG, getCatalogTemplate } from "../../../src/services/templates/catalog/index.js";
import { compileTemplate } from "../../../src/services/templates/compiler.js";
import { DEFAULT_BRAND_COLOR } from "../../../src/services/templates/master-layout.js";
import type { BrandContext, TemplateVersion } from "../../../src/services/templates/types.js";

/**
 * Test-send renders through services/templates (renderChunk), not the stand-in
 * Handlebars renderer it used before #8 merged. The stand-in registered no
 * helpers, and every catalog template uses {{default}} or {{formatDate}}, so
 * test-sending one threw "Missing helper" — a failure only a real test send
 * would have surfaced. These exercise the exact call sendTestEmail makes,
 * without a database.
 */
const UNSUBSCRIBE = "https://api.test/api/v1/unsubscribe?token=tok-tester";
const FROM = '"ECX 7.0 Team" <noreply@ecx.com.ng>';
const TESTER = { email: "lead@ecx.test", fullName: "Lee Lead" };

const versionOf = (slug: string): TemplateVersion => {
  const compiled = compileTemplate(getCatalogTemplate(slug)!);
  return { id: `v-${slug}`, subject: compiled.subject, compiledHtml: compiled.compiledHtml };
};

const render = (
  version: TemplateVersion,
  recipient: { email: string; fullName?: string | null } = TESTER,
  sampleData?: Record<string, unknown>,
  brand?: BrandContext
) =>
  renderTestEmail({
    version,
    campaignId: "camp-1",
    from: FROM,
    unsubscribeUrl: UNSUBSCRIBE,
    brand,
    recipient,
    sampleData,
  });

describe("renderTestEmail on the template catalog", () => {
  it.each(TEMPLATE_CATALOG.map((template) => template.slug))("renders %s with its helpers", (slug) => {
    const rendered = render(versionOf(slug), TESTER, getCatalogTemplate(slug)!.sampleData);

    const whole = `${rendered.subject}\n${rendered.html}\n${rendered.text}`;
    expect(whole).not.toMatch(/Missing helper/i);
    // Nothing left uninterpolated, in either the subject or the body.
    expect(whole).not.toContain("{{");
    expect(rendered.subject.trim()).not.toBe("");
    expect(rendered.text.trim()).not.toBe("");
  });

  // {{formatDate interview_at "short"}} sits in this template's SUBJECT, so a
  // missing helper there fails before the body is ever reached.
  it("runs formatDate in the subject and the body", () => {
    const rendered = render(
      versionOf("interview-invitation"),
      TESTER,
      getCatalogTemplate("interview-invitation")!.sampleData
    );

    expect(rendered.subject).not.toContain("formatDate");
    expect(rendered.subject).toMatch(/\d/);
    expect(rendered.text).toContain("2:30 pm WAT");
  });

  // {{default first_name "there"}}: first_name is derived from the recipient's
  // full name, and falls back when there is none.
  it("runs the default helper, using the recipient name when there is one", () => {
    const version = versionOf("interview-invitation");
    const sampleData = getCatalogTemplate("interview-invitation")!.sampleData;

    const named = render(version, TESTER, sampleData);
    const anonymous = render(version, { email: "", fullName: null }, sampleData);

    expect(named.text).toContain("Hi Lee,");
    expect(anonymous.text).toContain("Hi there,");
  });

  // A test email carries a REAL signed link, unlike the dashboard preview,
  // which renderPreview renders inert. Harmless: sendTestEmail signs it with
  // the tester's user id, which matches no campaign_recipients row.
  it("puts the tester's signed unsubscribe link in the body", () => {
    const rendered = render(
      versionOf("general-announcement"),
      TESTER,
      getCatalogTemplate("general-announcement")!.sampleData
    );

    // The href escapes "=" as "&#x3D;", which is valid HTML and which mail
    // clients resolve, so the unescaped URL is asserted on the text part.
    expect(rendered.html).toContain("api.test/api/v1/unsubscribe");
    expect(rendered.html).not.toContain('href="#"');
    expect(rendered.text).toContain(UNSUBSCRIBE);
  });

  // System variables are applied last by the templates module.
  it("does not let a spreadsheet column replace the unsubscribe link", () => {
    const rendered = render(versionOf("general-announcement"), TESTER, {
      ...getCatalogTemplate("general-announcement")!.sampleData,
      unsubscribe_url: "https://evil.example",
    });

    expect(rendered.html).not.toContain("evil.example");
    expect(rendered.text).toContain(UNSUBSCRIBE);
  });
});

describe("renderTestEmail error contract", () => {
  // An unknown helper can no longer even be saved: compileTemplate rejects one
  // at save time, which is a stronger guarantee than rendering it correctly.
  it("rejects an unknown helper at compile time, before anything is stored", () => {
    expect(() =>
      compileTemplate({
        bodyMjml: "<mj-section><mj-column><mj-text>hi</mj-text></mj-column></mj-section>",
        subject: '{{noSuchHelper "x"}}',
      })
    ).toThrow(/Unknown helper/);
  });

  // What can still reach the renderer is a compiled_html stored before that
  // check existed. The route answers 422 on TemplateRenderError; a raw
  // Handlebars throw would be a 500 on a content problem the user must fix.
  it("wraps a malformed stored template as TemplateRenderError, not a raw throw", () => {
    const version: TemplateVersion = { id: "v-bad", subject: "A plain subject", compiledHtml: "<p>{{#if}}</p>" };

    expect(() => render(version)).toThrow(TemplateRenderError);
  });

  it("refuses a subject that renders to nothing", () => {
    const compiled = compileTemplate({
      bodyMjml: "<mj-section><mj-column><mj-text>hi</mj-text></mj-column></mj-section>",
      subject: "{{absent_column}}",
    });
    const version: TemplateVersion = { id: "v-empty", subject: compiled.subject, compiledHtml: compiled.compiledHtml };

    expect(() => render(version)).toThrow(/subject renders to an empty string/);
  });
});

/**
 * A test send exists so the sender sees what recipients will get. Rendering it
 * without the campaign's track branding showed ECX defaults and an empty
 * {{track_name}}, so the one thing it is for — "does this look right?" — was
 * answered with the wrong colours.
 */
describe("renderTestEmail branding", () => {
  const template = getCatalogTemplate("general-announcement")!;
  const sampleData = template.sampleData;
  const TRACK: BrandContext = {
    trackName: "Software",
    primaryColor: "#0f766e",
    logoUrl: "https://cdn.test/logo.png",
  };

  it("carries the track's colour, logo and name into the copy", () => {
    const rendered = render(versionOf("general-announcement"), TESTER, sampleData, TRACK);

    expect(rendered.html).toContain("#0f766e");
    expect(rendered.html).toContain("https://cdn.test/logo.png");
    expect(rendered.text).toContain("Software");
  });

  // An untracked campaign (campaigns.track_id is nullable) must fall back to
  // exactly what the real send falls back to, not to something test-only.
  it("falls back to the ECX defaults for an untracked campaign", () => {
    const rendered = render(versionOf("general-announcement"), TESTER, sampleData, {
      trackName: null,
      primaryColor: null,
      logoUrl: null,
    });

    expect(rendered.html).toContain(DEFAULT_BRAND_COLOR);
    expect(rendered.html).not.toContain("cdn.test");
    expect(rendered.html).not.toContain("Software");
  });
});
