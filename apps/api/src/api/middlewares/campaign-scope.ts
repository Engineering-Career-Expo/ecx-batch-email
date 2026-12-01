import type { Request } from "express";
import { eq } from "drizzle-orm";
import { campaigns } from "../../db/schema.js";
import type { Database } from "../../services/campaigns/ports.js";

/**
 * Track resolver for authorize() on /campaigns/:id/* routes: one primary-key
 * lookup of campaigns.track_id.
 *
 * A missing campaign resolves to null, the same as an untracked one. That
 * denies a TRACK_LEAD (403) without revealing whether the id exists, and lets
 * ADMIN/CHAIRPERSON through to the handler, which answers 404.
 *
 * Requires uuidParam("id") to have run first.
 */
export function campaignTrackResolver(db: Database) {
  return async (req: Request): Promise<string | null> => {
    const campaignId = req.params.id;
    if (!campaignId) return null;
    const [row] = await db
      .select({ trackId: campaigns.trackId })
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .limit(1);
    return row?.trackId ?? null;
  };
}
