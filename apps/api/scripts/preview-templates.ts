/**
 * Renders every catalog template to HTML and plain-text files so they can be
 * checked by eye in a browser. Needs no database, .env, QStash or Resend.
 *
 *   npm --prefix apps/api run preview:templates
 *   npm --prefix apps/api run preview:templates -- --color "#b91c1c" --track "Hardware"
 *   npm --prefix apps/api run preview:templates -- --logo https://example.com/logo.png
 *
 * Output goes to apps/api/tmp/template-previews/ (git-ignored). Open index.html.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TEMPLATE_CATALOG, compileTemplate, renderChunk } from "../src/services/templates/index.js";

const arg = (name: string): string | undefined => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
};

const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(here, "../tmp/template-previews");
mkdirSync(outDir, { recursive: true });

const brand = {
  trackName: arg("track") ?? "Software Engineering",
  primaryColor: arg("color") ?? "#0f766e",
  logoUrl: arg("logo") ?? null,
};

const rows: string[] = [];

for (const template of TEMPLATE_CATALOG) {
  const compiled = compileTemplate(template);
  const [email] = renderChunk(
    { id: template.slug, subject: compiled.subject, compiledHtml: compiled.compiledHtml },
    [{ id: "preview-recipient", email: "ada.obi@example.com", fullName: "Ada Obi", mergeData: template.sampleData }],
    {
      campaignId: "preview-campaign",
      from: "ECX 7.0 Team <noreply@ecx.com.ng>",
      brand,
      unsubscribeUrl: () => "https://example.com/unsubscribe?token=preview",
    }
  );

  writeFileSync(resolve(outDir, `${template.slug}.html`), email!.html);
  writeFileSync(resolve(outDir, `${template.slug}.txt`), `Subject: ${email!.subject}\n\n${email!.text}\n`);

  rows.push(
    `<tr><td><a href="${template.slug}.html">${template.name}</a></td>` +
      `<td><a href="${template.slug}.txt">plain text</a></td>` +
      `<td>${escapeHtml(email!.subject)}</td>` +
      `<td><code>${compiled.variables.join(", ") || "none"}</code></td>` +
      `<td>${(Buffer.byteLength(email!.html) / 1024).toFixed(1)} KB</td></tr>`
  );
  console.log(`  ${template.slug.padEnd(26)} ${email!.subject}`);
}

writeFileSync(
  resolve(outDir, "index.html"),
  `<!doctype html><meta charset="utf-8"><title>ECX template previews</title>
<style>body{font:14px system-ui,sans-serif;margin:32px}td,th{padding:6px 12px;border-bottom:1px solid #ddd;text-align:left}</style>
<h1>ECX 7.0 template previews</h1>
<p>Track: <b>${escapeHtml(brand.trackName)}</b> · colour <b>${escapeHtml(brand.primaryColor)}</b> · logo ${brand.logoUrl ? escapeHtml(brand.logoUrl) : "none (wordmark)"}</p>
<table><tr><th>Template</th><th>Text</th><th>Subject</th><th>Variables</th><th>Size</th></tr>${rows.join("")}</table>`
);

console.log(`\nOpen ${pathToFileURL(resolve(outDir, "index.html")).href}`);

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
