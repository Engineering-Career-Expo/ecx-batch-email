import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_BRAND_COLOR,
  compileTemplate,
  getCatalogTemplate,
  renderChunk,
  renderPreview,
  type RecipientData,
  type RenderChunkContext,
  type TemplateVersion,
} from "../../../src/services/templates/index.js";
import { clearRenderCache, normalizeNameWord } from "../../../src/services/templates/renderer.js";

const NOW = new Date("2026-11-23T09:00:00Z");

const versionFrom = (bodyMjml: string, subject: string, id = "v-test"): TemplateVersion => {
  const compiled = compileTemplate({ bodyMjml, subject });
  return { id, subject: compiled.subject, compiledHtml: compiled.compiledHtml };
};

const simpleVersion = versionFrom(
  `<mj-section><mj-column>
     <mj-text>Hi {{first_name}} {{last_name}}, note: {{note}}</mj-text>
     <mj-text>Link: <a href="{{unsubscribe_url}}">u</a> email={{email}}</mj-text>
   </mj-column></mj-section>`,
  "Hello {{first_name}}: {{topic}}"
);

const context = (overrides: Partial<RenderChunkContext> = {}): RenderChunkContext => ({
  campaignId: "camp-1",
  from: "ECX 7.0 Team <noreply@ecx.com.ng>",
  unsubscribeUrl: (recipient) => `https://api.test/api/v1/unsubscribe?token=tok-${recipient.id}`,
  brand: { trackName: "Software", primaryColor: "#0f766e", logoUrl: "https://cdn.test/logo.png" },
  now: NOW,
  ...overrides,
});

const recipient = (overrides: Partial<RecipientData> = {}): RecipientData => ({
  id: "rec-1",
  email: "ada@example.com",
  fullName: "Ada Obi",
  mergeData: {},
  ...overrides,
});

beforeEach(() => clearRenderCache());

describe("renderChunk", () => {
  it("produces one Resend batch item per recipient, in input order", () => {
    const items = renderChunk(
      simpleVersion,
      [recipient({ id: "a", email: "a@x.test" }), recipient({ id: "b", email: "b@x.test" })],
      context()
    );

    expect(items.map((item) => item.to)).toEqual([["a@x.test"], ["b@x.test"]]);
    expect(items[0]!.from).toBe("ECX 7.0 Team <noreply@ecx.com.ng>");
  });

  it("adds one-click unsubscribe headers and correlation tags", () => {
    const [item] = renderChunk(simpleVersion, [recipient()], context());

    expect(item!.headers).toEqual({
      "List-Unsubscribe": "<https://api.test/api/v1/unsubscribe?token=tok-rec-1>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect(item!.tags).toEqual([
      { name: "campaign_id", value: "camp-1" },
      { name: "recipient_id", value: "rec-1" },
    ]);
    // Handlebars escapes "=" as &#x3D;; clients decode entities in attributes.
    expect(item!.html).toContain('href="https://api.test/api/v1/unsubscribe?token&#x3D;tok-rec-1"');
  });

  it("sets replyTo only when the campaign has one", () => {
    expect(renderChunk(simpleVersion, [recipient()], context())[0]).not.toHaveProperty("replyTo");
    expect(renderChunk(simpleVersion, [recipient()], context({ replyTo: "lead@ecx.com.ng" }))[0]!.replyTo).toBe(
      "lead@ecx.com.ng"
    );
  });

  it("HTML-escapes merge data from the spreadsheet", () => {
    const [item] = renderChunk(
      simpleVersion,
      [recipient({ mergeData: { note: '<img src=x onerror="alert(1)">' } })],
      context()
    );

    expect(item!.html).toContain("&lt;img src&#x3D;x onerror&#x3D;&quot;alert(1)&quot;&gt;");
    expect(item!.html).not.toContain("<img src=x");
  });

  it("does not HTML-escape the subject, and strips line breaks from it", () => {
    const [item] = renderChunk(
      simpleVersion,
      [recipient({ fullName: "Ada", mergeData: { topic: "Q&A\r\nBcc: evil@x.test" } })],
      context()
    );

    expect(item!.subject).toBe("Hello Ada: Q&A Bcc: evil@x.test");
  });

  it("never lets merge data override system variables such as unsubscribe_url or email", () => {
    const [item] = renderChunk(
      simpleVersion,
      [recipient({ mergeData: { unsubscribe_url: "https://evil.test", email: "spoof@x.test" } })],
      context()
    );

    expect(item!.html).not.toContain("evil.test");
    expect(item!.html).toContain("email=ada@example.com");
  });

  it("splits a full name when first and last names are not stored separately", () => {
    const [item] = renderChunk(simpleVersion, [recipient({ fullName: "  Ada   Grace Obi " })], context());

    expect(item!.subject).toBe("Hello Ada:");
    expect(item!.html).toContain("Hi Ada Grace Obi,");
  });

  it("prefers explicit first and last names", () => {
    const [item] = renderChunk(
      simpleVersion,
      [recipient({ firstName: "Tayo", lastName: "Obembe", fullName: "Someone Else" })],
      context()
    );

    expect(item!.html).toContain("Hi Tayo Obembe,");
  });

  it("fixes the casing of a name typed in all capitals or all lower case", () => {
    const greet = (fullName: string) => renderChunk(simpleVersion, [recipient({ fullName })], context())[0]!;

    expect(greet("ADAEZE OKAFOR").subject).toBe("Hello Adaeze:");
    expect(greet("ADAEZE OKAFOR").html).toContain("Hi Adaeze Okafor,");
    expect(greet("adaeze okafor").html).toContain("Hi Adaeze Okafor,");
    // Word by word: the capitalised word is fixed, the deliberate one is kept.
    expect(greet("ADAEZE McDonald").html).toContain("Hi Adaeze McDonald,");
  });

  it("applies the same casing fix to explicit first and last names", () => {
    const [item] = renderChunk(simpleVersion, [recipient({ firstName: "TAYO", lastName: "obembe" })], context());

    expect(item!.html).toContain("Hi Tayo Obembe,");
  });
});

describe("normalizeNameWord", () => {
  it.each([
    ["ADAEZE", "Adaeze"],
    ["adaeze", "Adaeze"],
    ["O'NEIL", "O'Neil"],
    ["o’neil", "O’Neil"],
    ["ADA-EZE", "Ada-Eze"],
    ["ÒKÉ", "Òké"],
    ["A", "A"],
    ["a", "A"],
    ["J.R.", "J.R."],
    ["j.r.", "J.R."],
  ])("fixes a word typed in one case: %s -> %s", (input, expected) => {
    expect(normalizeNameWord(input)).toBe(expected);
  });

  it.each(["McDonald", "DeLeon", "Adaeze", "MacLeod", "d'Arcy"])("leaves a mixed-case word as typed: %s", (word) => {
    expect(normalizeNameWord(word)).toBe(word);
  });

  it.each(["", "123", "-", "2nd"])("leaves a word with nothing to fix unchanged: %j", (word) => {
    expect(normalizeNameWord(word)).toBe(word);
  });
});

describe("renderChunk (continued)", () => {

  it("injects a valid track colour, and falls back to the ECX default for anything else", () => {
    const branded = renderChunk(simpleVersion, [recipient()], context())[0]!.html;
    const injected = renderChunk(
      simpleVersion,
      [recipient()],
      context({ brand: { primaryColor: "red;background:url(https://evil.test)" } })
    )[0]!.html;

    expect(branded).toContain("#0f766e");
    expect(injected).not.toContain("evil.test");
    expect(injected).toContain(DEFAULT_BRAND_COLOR);
  });

  it("shows the logo for an https URL and the text wordmark otherwise", () => {
    const withLogo = renderChunk(simpleVersion, [recipient()], context())[0]!.html;
    const httpLogo = renderChunk(simpleVersion, [recipient()], context({ brand: { logoUrl: "http://cdn.test/l.png" } }))[0]!.html;

    expect(withLogo).toContain('src="https://cdn.test/logo.png"');
    expect(httpLogo).not.toContain("cdn.test/l.png");
    expect(httpLogo).toContain("ECX 7.0");
  });

  it("is deterministic: identical inputs give byte-identical payloads (Resend 409s on drift)", () => {
    const recipients = [recipient({ id: "a" }), recipient({ id: "b" })];

    const first = renderChunk(simpleVersion, recipients, context());
    clearRenderCache();
    const second = renderChunk(simpleVersion, recipients, context());

    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("refuses more than 100 recipients, the Resend batch limit", () => {
    const tooMany = Array.from({ length: 101 }, (_, i) => recipient({ id: `r${i}` }));

    expect(() => renderChunk(simpleVersion, tooMany, context())).toThrow(RangeError);
  });

  it("produces a plain-text alternative without markup or the hidden preview text", () => {
    const template = getCatalogTemplate("interview-invitation")!;
    const compiled = compileTemplate(template);
    const version: TemplateVersion = { id: "v-int", subject: compiled.subject, compiledHtml: compiled.compiledHtml };

    const [item] = renderChunk(version, [recipient({ mergeData: template.sampleData })], context());

    // No HTML tags. (Links legitimately appear as <https://...>.)
    expect(item!.text).not.toMatch(/<\/?[a-z][a-z0-9]*[\s/>]/i);
    expect(item!.text).not.toContain(template.preheader);
    expect(item!.text).toContain("Time: 2:30 pm WAT");
    expect(item!.text).toContain("https://meet.google.com/abc-defg-hij");
    expect(item!.text).toContain("Unsubscribe <https://api.test/api/v1/unsubscribe?token=tok-rec-1>");
  });

  it("renders a full 100-recipient chunk of a catalog template quickly", () => {
    const template = getCatalogTemplate("interview-invitation")!;
    const compiled = compileTemplate(template);
    const version: TemplateVersion = { id: "v-perf", subject: compiled.subject, compiledHtml: compiled.compiledHtml };
    const recipients = Array.from({ length: 100 }, (_, i) =>
      recipient({ id: `r${i}`, email: `r${i}@x.test`, fullName: `Applicant ${i}`, mergeData: template.sampleData })
    );

    const started = performance.now();
    const items = renderChunk(version, recipients, context());
    const elapsed = performance.now() - started;

    expect(items).toHaveLength(100);
    expect(new Set(items.map((item) => item.headers["List-Unsubscribe"])).size).toBe(100);
    // The PRD budget is p95 < 15 s for the WHOLE handler; rendering must be a
    // small slice of it. Generous ceiling so slow CI machines do not flake.
    expect(elapsed).toBeLessThan(3_000);
  });
});

describe("renderPreview", () => {
  it("renders through the same path as sending, with an inert unsubscribe link", () => {
    const template = getCatalogTemplate("general-announcement")!;
    const compiled = compileTemplate(template);

    const preview = renderPreview({
      templateVersion: { id: "v-prev", subject: compiled.subject, compiledHtml: compiled.compiledHtml },
      sampleData: template.sampleData,
      now: NOW,
    });

    expect(preview.subject).toBe("ECX 7.0 webinar this Saturday");
    expect(preview.html).toContain('href="#"');
    expect(preview.html).toContain("Hi Ada,");
    expect(preview.text).toContain("Register for the webinar");
  });
});
