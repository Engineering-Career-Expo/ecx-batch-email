import Handlebars from "handlebars";
import { convert } from "html-to-text";
import { TemplateRenderError, type TestEmailRenderer } from "../ports.js";

/**
 * Default TestEmailRenderer, used until the template module (services/templates,
 * Contract 2) exists on `development`. Same model as Contract 2: MJML is
 * already compiled into template_versions.compiled_html, so rendering is
 * Handlebars interpolation only.
 *
 * An isolated instance, so helpers or partials registered on the global
 * Handlebars by any other module can never change what a test email renders.
 * Handlebars >= 4.6 also blocks prototype access from templates by default.
 */
const handlebars = Handlebars.create();

const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));

function renderPart(
  part: "subject" | "html",
  source: string,
  data: Record<string, unknown>,
  options: CompileOptions
): string {
  try {
    // compile() is lazy: syntax errors surface on the first call, so both
    // steps must sit inside the try.
    return handlebars.compile(source, options)(data);
  } catch (err) {
    throw new TemplateRenderError(`The ${part} template could not be rendered: ${describe(err)}`, part, {
      cause: err,
    });
  }
}

export function handlebarsTestRenderer(): TestEmailRenderer {
  return {
    render(version, variables) {
      // Own copy: rendering must never be able to mutate the caller's data.
      const data: Record<string, unknown> = { ...variables };

      // The subject is a header, not HTML: escaping would put "&amp;" in the
      // inbox. Line breaks are folded because a header value cannot hold them.
      const subject = renderPart("subject", version.subject, data, { noEscape: true })
        .replace(/[\r\n\t]+/g, " ")
        .trim();
      if (subject === "") {
        throw new TemplateRenderError("The subject renders to an empty string", "subject");
      }

      // Default escaping: merge values are untrusted spreadsheet data.
      const html = renderPart("html", version.compiledHtml, data, {});

      const text = convert(html, {
        wordwrap: 100,
        selectors: [
          { selector: "img", format: "skip" },
          { selector: "a", options: { hideLinkHrefIfSameAsText: true } },
        ],
      }).trim();

      return { subject, html, text };
    },
  };
}
