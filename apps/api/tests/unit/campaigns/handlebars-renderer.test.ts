import Handlebars from "handlebars";
import { afterEach, describe, expect, it } from "vitest";
import { handlebarsTestRenderer } from "../../../src/services/campaigns/adapters/handlebars-renderer.js";
import { TemplateRenderError } from "../../../src/services/campaigns/ports.js";

const renderer = handlebarsTestRenderer();

function renderError(fn: () => unknown): TemplateRenderError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(TemplateRenderError);
    return err as TemplateRenderError;
  }
  throw new Error("expected a TemplateRenderError");
}

describe("handlebarsTestRenderer", () => {
  afterEach(() => {
    Handlebars.unregisterHelper("shout");
  });

  it("interpolates merge data into subject, HTML and plaintext", () => {
    const out = renderer.render(
      { subject: "Hi {{name}}", compiledHtml: '<p>Hello <b>{{name}}</b></p><a href="{{unsubscribe_url}}">Unsubscribe</a>' },
      { name: "Ada", unsubscribe_url: "https://api.example.com/u?t=abc" }
    );

    expect(out.subject).toBe("Hi Ada");
    // "=" is entity-encoded by Handlebars; inside an attribute that is valid
    // HTML, and clients decode it back to the original URL.
    expect(out.html).toBe('<p>Hello <b>Ada</b></p><a href="https://api.example.com/u?t&#x3D;abc">Unsubscribe</a>');
    expect(out.text).toContain("Hello Ada");
    expect(out.text).toContain("https://api.example.com/u?t=abc");
    expect(out.text).not.toMatch(/<[a-z]/i);
  });

  // Merge values are untrusted spreadsheet data.
  it("HTML-escapes merge values in the body", () => {
    const out = renderer.render({ subject: "x", compiledHtml: "<p>{{name}}</p>" }, { name: '<script>alert("x")</script>' });
    expect(out.html).toBe("<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</p>");
  });

  it("does not HTML-escape the subject, which is a header", () => {
    expect(renderer.render({ subject: "{{a}} & {{b}}", compiledHtml: "" }, { a: "Q&A", b: "<Day 1>" }).subject).toBe(
      "Q&A & <Day 1>"
    );
  });

  it("folds line breaks out of the subject", () => {
    expect(renderer.render({ subject: "Hi\r\n{{name}}\tthere", compiledHtml: "" }, { name: "Ada\nBcc: x" }).subject).toBe(
      "Hi Ada Bcc: x there"
    );
  });

  it("renders missing variables as empty rather than failing", () => {
    expect(renderer.render({ subject: "Hi {{name}}!", compiledHtml: "<p>{{nope}}</p>" }, {}).html).toBe("<p></p>");
  });

  it("refuses a subject that renders empty", () => {
    expect(renderError(() => renderer.render({ subject: "{{name}}", compiledHtml: "" }, {})).part).toBe("subject");
  });

  it("reports which part of a malformed template failed", () => {
    expect(renderError(() => renderer.render({ subject: "Hi {{#if}}", compiledHtml: "" }, {})).part).toBe("subject");
    expect(renderError(() => renderer.render({ subject: "ok", compiledHtml: "<p>{{#each}}" }, {})).part).toBe("html");
  });

  it("is isolated from helpers registered on the global Handlebars", () => {
    Handlebars.registerHelper("shout", (s: string) => s.toUpperCase());
    expect(renderError(() => renderer.render({ subject: "ok", compiledHtml: '{{shout "x"}}' }, {})).part).toBe("html");
  });

  it("does not expose prototype properties to templates", () => {
    expect(renderer.render({ subject: "ok", compiledHtml: "[{{constructor.name}}]" }, {}).html).toBe("[]");
  });

  it("does not mutate the caller's variables", () => {
    const variables = Object.freeze({ name: "Ada" });
    expect(() => renderer.render({ subject: "{{name}}", compiledHtml: "{{name}}" }, variables)).not.toThrow();
  });
});
