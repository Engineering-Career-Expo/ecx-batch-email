import { describe, expect, it } from "vitest";
import { TemplateRenderError } from "../../../src/services/campaigns/ports.js";
import { renderTestEmail } from "../../../src/services/campaigns/test-send.js";
import { TEMPLATE_CATALOG, getCatalogTemplate } from "../../../src/services/templates/catalog/index.js";
import { compileTemplate } from "../../../src/services/templates/compiler.js";
import type { TemplateVersion } from "../../../src/services/templates/types.js";

/**
 * Test-send renders through services/templates (renderPreview), not the
 * stand-in Handlebars renderer it used before #8 merged. The stand-in
 * registered no helpers, and every catalog template uses {{default}} or
 * {{formatDate}}, so test-sending one threw "Missing helper" — a failure only a
 * real test send would have surfaced. These exercise the exact call
 * sendTestEmail makes, without a database.
 */
const versionOf = (slug: string): TemplateVersion => {
  const compiled = compileTemplate(getCatalogTemplate(slug)!);
  return { id: `v-${slug}`, subject: compiled.subject, compiledHtml: compiled.compiledHtml };
};

const TESTER = { email: "lead@ecx.test", fullName: "Lee Lead" };

describe("renderTestEmail on the template catalog", () => {
  it.each(TEMPLATE_CATALOG.map((template) => template.slug))("renders %s with its helpers", (slug) => {
    const rendered = renderTestEmail({
      version: versionOf(slug),
      recipient: TESTER,
      sampleData: getCatalogTemplate(slug)!.sampleData,
    });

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
    const rendered = renderTestEmail({
      version: versionOf("interview-invitation"),
      recipient: TESTER,
      sampleData: getCatalogTemplate("interview-invitation")!.sampleData,
    });

    expect(rendered.subject).not.toContain("formatDate");
    expect(rendered.subject).toMatch(/\d/);
    expect(rendered.text).toContain("2:30 pm WAT");
  });

  // {{default first_name "there"}}: first_name is derived from the recipient's
  // full name, and falls back when there is none.
  it("runs the default helper, using the recipient name when there is one", () => {
    const version = versionOf("interview-invitation");
    const sampleData = getCatalogTemplate("interview-invitation")!.sampleData;

    const named = renderTestEmail({ version, recipient: TESTER, sampleData });
    const anonymous = renderTestEmail({ version, recipient: { email: "nobody@ecx.test" }, sampleData });

    expect(named.text).toContain("Hi Lee,");
    expect(anonymous.text).toContain("Hi there,");
  });

  // renderPreview deliberately makes the in-body link inert; the real signed
  // URL travels in the List-Unsubscribe header that sendTestEmail sets.
  it("leaves the in-body unsubscribe link inert", () => {
    const rendered = renderTestEmail({
      version: versionOf("general-announcement"),
      recipient: TESTER,
      sampleData: getCatalogTemplate("general-announcement")!.sampleData,
    });

    expect(rendered.html).toContain('href="#"');
    expect(rendered.html).not.toContain("/api/v1/unsubscribe");
  });
});

describe("renderTestEmail error contract", () => {
  // An unknown helper can no longer even be saved: compileTemplate rejects one
  // at save time ("Unknown helper ... Available helpers: ..."), which is a
  // stronger guarantee than rendering it correctly. What can still reach the
  // renderer is a compiled_html stored before that check existed, so the wrap
  // is exercised with a malformed stored body. The route answers 422 on
  // TemplateRenderError; a raw Handlebars throw would be a 500 on a content
  // problem the user has to fix.
  it("rejects an unknown helper at compile time, before anything is stored", () => {
    expect(() =>
      compileTemplate({
        bodyMjml: "<mj-section><mj-column><mj-text>hi</mj-text></mj-column></mj-section>",
        subject: '{{noSuchHelper "x"}}',
      })
    ).toThrow(/Unknown helper/);
  });

  it("wraps a malformed stored template as TemplateRenderError, not a raw throw", () => {
    const version: TemplateVersion = {
      id: "v-bad",
      subject: "A plain subject",
      compiledHtml: "<p>{{#if}}</p>",
    };

    expect(() => renderTestEmail({ version, recipient: TESTER })).toThrow(TemplateRenderError);
  });

  it("refuses a subject that renders to nothing", () => {
    const compiled = compileTemplate({
      bodyMjml: "<mj-section><mj-column><mj-text>hi</mj-text></mj-column></mj-section>",
      subject: "{{absent_column}}",
    });
    const version: TemplateVersion = { id: "v-empty", subject: compiled.subject, compiledHtml: compiled.compiledHtml };

    expect(() => renderTestEmail({ version, recipient: TESTER })).toThrow(/subject renders to an empty string/);
  });
});
