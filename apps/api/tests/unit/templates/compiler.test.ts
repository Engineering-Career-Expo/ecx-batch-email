import { describe, expect, it } from "vitest";
import {
  BRAND_COLOR_SENTINEL,
  TEMPLATE_CATALOG,
  TemplateCompileError,
  compileTemplate,
} from "../../../src/services/templates/index.js";

const section = (inner: string) => `<mj-section><mj-column>${inner}</mj-column></mj-section>`;

const compile = (body: string, subject = "Hello {{first_name}}") => compileTemplate({ bodyMjml: body, subject });

const compileError = (fn: () => unknown): TemplateCompileError => {
  try {
    fn();
  } catch (err) {
    if (err instanceof TemplateCompileError) return err;
    throw err;
  }
  throw new Error("expected a TemplateCompileError");
};

describe("compileTemplate", () => {
  it("wraps the body in the master layout and produces a full HTML document", () => {
    const { compiledHtml } = compile(section("<mj-text>Body text</mj-text>"));

    expect(compiledHtml).toMatch(/^<!doctype html>/i);
    expect(compiledHtml).toContain("Body text");
    expect(compiledHtml).toContain("{{unsubscribe_url}}");
    expect(compiledHtml).toContain("{{#if logo_url}}");
  });

  it("replaces every brand colour sentinel with the {{brand_color}} placeholder", () => {
    const { compiledHtml } = compile(section(`<mj-button href="https://x.test" background-color="${BRAND_COLOR_SENTINEL}">Go</mj-button>`));

    expect(compiledHtml.toLowerCase()).not.toContain(BRAND_COLOR_SENTINEL);
    expect(compiledHtml).toContain("{{brand_color}}");
  });

  it("reports template-specific variables, excluding system variables and helper names", () => {
    const { variables } = compile(
      section(
        '<mj-text>Hi {{first_name}}, {{formatDate interview_at "long"}} {{#if meet_url}}{{meet_url}}{{/if}} {{default room "TBC"}}</mj-text>'
      ),
      "Interview {{track_name}} {{cohort}}"
    );

    expect(variables).toEqual(["cohort", "interview_at", "meet_url", "room"]);
  });

  it("keeps a conditional around whole elements when it is written with mj-raw", () => {
    const { compiledHtml } = compile(
      section('<mj-raw>{{#if cta_url}}</mj-raw><mj-button href="{{cta_url}}">Go</mj-button><mj-raw>{{/if}}</mj-raw>')
    );

    expect(compiledHtml).toContain("{{#if cta_url}}");
  });

  it("rejects a bare conditional around elements, which MJML would silently drop", () => {
    const error = compileError(() =>
      compile(section('{{#if cta_url}}<mj-button href="{{cta_url}}">Go</mj-button>{{/if}}'))
    );

    expect(error.issues.some((issue) => issue.message.includes("dropped by MJML"))).toBe(true);
  });

  it("rejects triple-stash, which would disable escaping", () => {
    const error = compileError(() => compile(section("<mj-text>{{{bio}}}</mj-text>")));

    expect(error.issues[0]!.message).toMatch(/Triple-stash/);
  });

  it("rejects triple-stash in the subject too", () => {
    expect(() => compile(section("<mj-text>ok</mj-text>"), "{{{headline}}}")).toThrow(TemplateCompileError);
  });

  it("reports Handlebars syntax errors against the source, before running MJML", () => {
    const error = compileError(() => compile(section("<mj-text>{{#if x}}unclosed</mj-text>")));

    expect(error.issues[0]!.message).toMatch(/Handlebars syntax error in body/);
  });

  it("rejects invalid MJML", () => {
    expect(() => compile(section('<mj-text padding="not-a-size">x</mj-text>'))).toThrow();
  });
});

describe("template catalog", () => {
  it("contains the five templates the PRD requires", () => {
    expect(TEMPLATE_CATALOG.map((template) => template.slug)).toEqual([
      "application-receipt",
      "interview-invitation",
      "admission-offer",
      "rejection-encouragement",
      "general-announcement",
    ]);
  });

  it.each(TEMPLATE_CATALOG.map((template) => [template.slug, template] as const))(
    "%s compiles, and every required and sample variable is one it actually uses",
    (_slug, template) => {
      const { variables } = compileTemplate(template);

      for (const name of template.requiredVariables) expect(variables).toContain(name);
      for (const name of Object.keys(template.sampleData)) expect(variables).toContain(name);
    }
  );
});
