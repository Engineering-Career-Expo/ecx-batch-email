import { API_V1_PREFIX, ROUTES } from "../../config/constants.js";
import { createUnsubscribeToken } from "../../lib/tokens.js";
import type { RecipientData } from "./types.js";

/**
 * Production unsubscribe link builder for RenderChunkContext.unsubscribeUrl.
 *
 * Kept out of renderer.ts on purpose: the token is signed with
 * UNSUBSCRIBE_TOKEN_SECRET, so importing this pulls in validated env. The
 * renderer stays pure and testable with a stub.
 *
 * The URL points at the public endpoint mounted under /api/v1 (PRD v2 s9.5),
 * which accepts both a GET click and the RFC 8058 one-click POST. The token is
 * bound to the campaign AND the recipient, so it cannot be replayed for
 * someone else.
 */
export function createUnsubscribeUrlBuilder(
  campaignId: string,
  baseUrl: string
): (recipient: RecipientData) => string {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}${API_V1_PREFIX}${ROUTES.UNSUBSCRIBE}`;
  return (recipient) =>
    `${endpoint}?token=${encodeURIComponent(createUnsubscribeToken({ campaignId, recipientId: recipient.id }))}`;
}
