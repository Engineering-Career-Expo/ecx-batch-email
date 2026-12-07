/**
 * The ECX 7.0 master layout: every template's body is wrapped in this shell
 * before MJML compilation, so the header, brand colour and compliant footer
 * are identical across the catalog and cannot be forgotten by a template.
 *
 * Authoring rules for template bodies (enforced by compiler.ts):
 *  - The body is a sequence of <mj-section> elements.
 *  - `{{var}}` works in text and in attribute values such as href and src.
 *  - A conditional or loop INSIDE text is fine: <mj-text>{{#if x}}...{{/if}}</mj-text>.
 *  - A conditional AROUND whole elements must use mj-raw, because MJML drops
 *    bare text between elements:
 *      <mj-raw>{{#if cta_url}}</mj-raw> <mj-button .../> <mj-raw>{{/if}}</mj-raw>
 *  - Colour attributes cannot hold `{{...}}` (MJML validates them as colours).
 *    Use BRAND_COLOR_SENTINEL; it is swapped for `{{brand_color}}` after
 *    compilation.
 */

/**
 * A valid hex colour MJML accepts, replaced with `{{brand_color}}` after
 * compilation so each campaign renders in its own track's colour. Chosen to be
 * a colour nobody would pick on purpose.
 */
export const BRAND_COLOR_SENTINEL = "#ec0ec0";

/** ECX default accent, used when a track has no valid brand colour. */
export const DEFAULT_BRAND_COLOR = "#2563eb";

/**
 * Variables the layout and renderer provide for every recipient. Template data
 * cannot override these (renderer.ts applies them last), so a spreadsheet
 * column called `unsubscribe_url` can never redirect the unsubscribe link.
 */
export const SYSTEM_VARIABLES = [
  "email",
  "first_name",
  "last_name",
  "full_name",
  "track_name",
  "brand_color",
  "logo_url",
  "unsubscribe_url",
  "current_year",
  "subject",
] as const;

export function wrapInMasterLayout(bodyMjml: string, options: { preheader?: string } = {}): string {
  // The preheader is plain text placed inside MJML markup: a "<" or "&" typed by
  // an author would otherwise be parsed as markup. Quotes are left alone so
  // Handlebars string arguments ({{default x "y"}}) still parse.
  const preheader = (options.preheader ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  return `<mjml>
  <mj-head>
    <mj-title>{{subject}}</mj-title>
    ${preheader ? `<mj-preview>${preheader}</mj-preview>` : ""}
    <mj-attributes>
      <mj-all font-family="Helvetica, Arial, sans-serif" />
      <mj-text font-size="15px" line-height="1.6" color="#1f2937" padding="8px 24px" />
      <mj-button background-color="${BRAND_COLOR_SENTINEL}" color="#ffffff" font-size="15px" font-weight="bold" border-radius="6px" inner-padding="12px 24px" padding="16px 24px" />
      <mj-section padding="0px" />
    </mj-attributes>
    <mj-style>
      a { color: ${BRAND_COLOR_SENTINEL}; }
      .ecx-footer a { color: #6b7280; }
    </mj-style>
  </mj-head>
  <mj-body background-color="#f3f4f6" width="600px">
    <mj-section padding="24px 0px 0px 0px">
      <mj-column>
        <mj-spacer height="1px" />
      </mj-column>
    </mj-section>

    <mj-section background-color="${BRAND_COLOR_SENTINEL}" border-radius="8px 8px 0px 0px" padding="20px 0px">
      <mj-column>
        <mj-raw>{{#if logo_url}}</mj-raw>
        <mj-image src="{{logo_url}}" alt="ECX 7.0" width="140px" padding="0px 24px" />
        <mj-raw>{{else}}</mj-raw>
        <mj-text align="center" color="#ffffff" font-size="22px" font-weight="bold" padding="0px 24px">ECX 7.0</mj-text>
        <mj-raw>{{/if}}</mj-raw>
        <mj-raw>{{#if track_name}}</mj-raw>
        <mj-text align="center" color="#ffffff" font-size="13px" padding="4px 24px 0px 24px">{{track_name}} Track</mj-text>
        <mj-raw>{{/if}}</mj-raw>
      </mj-column>
    </mj-section>

    <mj-wrapper background-color="#ffffff" padding="16px 0px 24px 0px">
${bodyMjml}
    </mj-wrapper>

    <mj-section padding="16px 0px 32px 0px" css-class="ecx-footer">
      <mj-column>
        <mj-text align="center" font-size="12px" line-height="1.5" color="#6b7280">
          Engineering Career Expo (ECX 7.0) &middot; University of Lagos Engineering Society<br />
          You are receiving this email because of your involvement with ECX 7.0.<br />
          <a href="{{unsubscribe_url}}">Unsubscribe</a> from future ECX emails.<br />
          &copy; {{current_year}} ECX
        </mj-text>
      </mj-column>
    </mj-section>
  </mj-body>
</mjml>`;
}
