import { admissionOffer } from "./admission-offer.js";
import { applicationReceipt } from "./application-receipt.js";
import { generalAnnouncement } from "./general-announcement.js";
import { interviewInvitation } from "./interview-invitation.js";
import { rejectionEncouragement } from "./rejection-encouragement.js";
import type { CatalogTemplate } from "./types.js";

export type { CatalogTemplate };

/** The five pre-built templates required by PRD v2 s6.4.4, in dashboard order. */
export const TEMPLATE_CATALOG: readonly CatalogTemplate[] = [
  applicationReceipt,
  interviewInvitation,
  admissionOffer,
  rejectionEncouragement,
  generalAnnouncement,
];

export function getCatalogTemplate(slug: string): CatalogTemplate | undefined {
  return TEMPLATE_CATALOG.find((template) => template.slug === slug);
}
