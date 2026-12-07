/**
 * Dynamic email templating (PRD v2 s6.4).
 *
 *   Save time:  compileTemplate()  MJML + master layout -> compiled_html
 *   Send time:  renderChunk()      compiled_html + recipients -> Resend batch
 *   Preview:    renderPreview()    same path as sending, inert unsubscribe link
 *
 * Unsubscribe URLs are built by ./unsubscribe.ts, imported separately because
 * it needs the signing secret from env.
 */
export { compileTemplate, collectVariables, TemplateCompileError } from "./compiler.js";
export type { CompileTemplateInput, CompiledTemplate, TemplateIssue } from "./compiler.js";
export { renderChunk, renderPreview, buildTemplateData, safeBrandColor } from "./renderer.js";
export type { PreviewInput } from "./renderer.js";
export { toPlainText } from "./plaintext.js";
export { BRAND_COLOR_SENTINEL, DEFAULT_BRAND_COLOR, SYSTEM_VARIABLES, wrapInMasterLayout } from "./master-layout.js";
export { TEMPLATE_CATALOG, getCatalogTemplate } from "./catalog/index.js";
export type { CatalogTemplate } from "./catalog/index.js";
export type {
  BrandContext,
  RecipientData,
  RenderChunkContext,
  ResendBatchEmailItem,
  ResendTag,
  TemplateVersion,
} from "./types.js";
