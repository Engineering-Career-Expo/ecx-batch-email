import { describe, expect, it } from "vitest";
import { createTemplateEngine } from "../../../src/services/templates/helpers.js";

const engine = createTemplateEngine();
const render = (source: string, data: Record<string, unknown> = {}) => engine.compile(source)(data);

describe("formatDate", () => {
  // 13:30 UTC is 14:30 in Lagos (WAT, UTC+1, no daylight saving).
  const at = "2026-11-27T13:30:00Z";

  it("formats in Lagos time and labels times as WAT", () => {
    expect(render('{{formatDate d "time"}}', { d: at })).toBe("2:30 pm WAT");
    expect(render('{{formatDate d "short"}}', { d: at })).toBe("27 Nov 2026");
    expect(render('{{formatDate d "long"}}', { d: at })).toBe("Friday, 27 November 2026");
    expect(render('{{formatDate d "datetime"}}', { d: at })).toBe("Friday, 27 November 2026 at 2:30 pm WAT");
  });

  it("defaults to the long format", () => {
    expect(render("{{formatDate d}}", { d: at })).toBe("Friday, 27 November 2026");
  });

  it("uses the Lagos date, not the UTC date, near midnight", () => {
    // 23:30 UTC on the 27th is 00:30 on the 28th in Lagos.
    expect(render('{{formatDate d "short"}}', { d: "2026-11-27T23:30:00Z" })).toBe("28 Nov 2026");
  });

  it("returns an unparseable value as written instead of blanking it", () => {
    expect(render("{{formatDate d}}", { d: "next Tuesday" })).toBe("next Tuesday");
  });

  it("renders nothing for a missing value", () => {
    expect(render("[{{formatDate d}}]")).toBe("[]");
  });
});

describe("capitalize", () => {
  it("upper-cases only the first character", () => {
    expect(render("{{capitalize s}}", { s: "software engineering" })).toBe("Software engineering");
  });

  it("renders nothing for a missing value", () => {
    expect(render("[{{capitalize s}}]")).toBe("[]");
  });
});

describe("default", () => {
  it("uses the fallback for missing, null and blank values", () => {
    expect(render('{{default v "there"}}')).toBe("there");
    expect(render('{{default v "there"}}', { v: null })).toBe("there");
    expect(render('{{default v "there"}}', { v: "   " })).toBe("there");
  });

  it("keeps a real value, including zero", () => {
    expect(render('{{default v "there"}}', { v: "Ada" })).toBe("Ada");
    expect(render('{{default v "none"}}', { v: 0 })).toBe("0");
  });

  it("still escapes the chosen value", () => {
    expect(render('{{default v "x"}}', { v: "<b>" })).toBe("&lt;b&gt;");
  });
});

describe("ifEquals", () => {
  const source = '{{#ifEquals track "software"}}yes{{else}}no{{/ifEquals}}';

  it("renders the main block on a match and the inverse otherwise", () => {
    expect(render(source, { track: "software" })).toBe("yes");
    expect(render(source, { track: "hardware" })).toBe("no");
  });

  it("compares numbers and strings by their text", () => {
    expect(render('{{#ifEquals n "3"}}yes{{/ifEquals}}', { n: 3 })).toBe("yes");
  });
});

describe("nl2br", () => {
  it("turns line breaks into <br>", () => {
    expect(render("{{nl2br s}}", { s: "one\ntwo\r\nthree" })).toBe("one<br>\ntwo<br>\nthree");
  });

  it("escapes markup before adding <br>, so it cannot be used to inject HTML", () => {
    expect(render("{{nl2br s}}", { s: '<script>alert("x")</script>\nok' })).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;<br>\nok"
    );
  });
});
