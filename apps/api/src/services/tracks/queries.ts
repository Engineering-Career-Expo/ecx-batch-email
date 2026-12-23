import { and, asc, eq, inArray } from "drizzle-orm";
import { tracks } from "../../db/schema.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import type { Queryable } from "../campaigns/ports.js";

export interface TrackSummary {
  id: string;
  name: string;
  slug: string;
  brandPrimaryColor: string;
}

/**
 * Active tracks the user can put a campaign on, by name.
 *
 * Same scope rule as campaigns (isWithinTrackScope): ADMIN and CHAIRPERSON
 * see every track; a TRACK_LEAD sees only the tracks in their track_ids, and
 * none when that list is empty. An inactive track is hidden from everyone,
 * since no new campaign should be put on it.
 */
export async function listTracks(q: Queryable, user: AuthenticatedUser): Promise<{ items: TrackSummary[] }> {
  const conditions = [eq(tracks.isActive, true)];
  if (user.role === "TRACK_LEAD") {
    if (user.trackIds.length === 0) return { items: [] };
    conditions.push(inArray(tracks.id, user.trackIds));
  }

  const items = await q
    .select({
      id: tracks.id,
      name: tracks.name,
      slug: tracks.slug,
      brandPrimaryColor: tracks.brandPrimaryColor,
    })
    .from(tracks)
    .where(and(...conditions))
    .orderBy(asc(tracks.name), asc(tracks.id));

  return { items };
}
