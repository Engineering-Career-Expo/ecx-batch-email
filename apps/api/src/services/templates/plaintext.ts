import { compile } from "html-to-text";

/**
 * text/plain alternative for every email. Spam filters penalise HTML-only mail,
 * and some recipients read plain text by choice.
 *
 * Compiled once at module load: html-to-text's compile() pre-processes the
 * options, so per-recipient conversion is just the tree walk.
 */
const convert = compile({
  wordwrap: 78,
  selectors: [
    // Logos and spacer images carry no meaning in plain text.
    { selector: "img", format: "skip" },
    // The inbox preview text is a hidden div at the top of the body.
    { selector: "div[style*='display:none']", format: "skip" },
    { selector: "a", options: { hideLinkHrefIfSameAsText: true, linkBrackets: ["<", ">"] } },
    // Layout tables are presentation, not data: read them as blocks.
    { selector: "table", format: "block" },
    { selector: "tr", format: "block" },
    { selector: "td", format: "block" },
    { selector: "h1", options: { uppercase: false } },
    { selector: "h2", options: { uppercase: false } },
  ],
});

export function toPlainText(html: string): string {
  return convert(html)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
