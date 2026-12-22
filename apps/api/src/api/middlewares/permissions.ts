import type { UserRole } from "../../types/auth.js";

/**
 * The authorization matrix, as data: one lookup instead of `role ===` checks
 * spread across route files. Routes declare a permission, never a role.
 *
 * The docs fix three rules (DATABASE_SCHEMA.md s2) — only ADMIN removes
 * suppression rows and uses admin controls, CHAIRPERSON sends across tracks,
 * TRACK_LEAD only for assigned tracks. The rest below reads across those, and
 * is the part to review with the team.
 */
export interface PermissionRule {
  readonly roles: readonly UserRole[];
  /** Role check alone is not enough; the resource's track must be in scope. */
  readonly trackScoped: boolean;
}

export const PERMISSIONS = {
  "campaign:read": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: true },
  "campaign:write": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: true },
  "campaign:dispatch": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: true },
  "campaign:control": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: true },
  "campaign:test-send": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: true },

  "upload:create": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: true },

  "template:read": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: false },

  // Every role picks a track when creating a campaign. A list has no single
  // track, so scope is applied in the query: a lead sees only their own.
  "track:read": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: false },
  // A lead may edit their own track's templates, not the shared master ones
  // (templates.track_id NULL = generic, so scope denies leads).
  "template:write": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: true },

  // Global list: an address suppressed for one track must not be mailed by
  // another, so every role reads it. Adding only ever STOPS mail.
  "suppression:read": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: false },
  "suppression:create": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: false },
  // Removal re-enables mail to someone who bounced, complained or opted out:
  // the most consequential action here, so ADMIN only (DATABASE_SCHEMA.md s2).
  "suppression:remove": { roles: ["ADMIN"], trackScoped: false },

  // "...and use admin controls", e.g. pausing the resend-global flow key.
  "admin:killswitch": { roles: ["ADMIN"], trackScoped: false },
} as const satisfies Record<string, PermissionRule>;

export type Permission = keyof typeof PERMISSIONS;

export const permissionRule = (permission: Permission): PermissionRule => PERMISSIONS[permission];

export const roleHasPermission = (role: UserRole, permission: Permission): boolean =>
  (PERMISSIONS[permission].roles as readonly UserRole[]).includes(role);

/**
 * Track scope. ADMIN and CHAIRPERSON are never track-limited, whatever
 * track_ids holds: it is read for TRACK_LEAD only (DATABASE_SCHEMA.md s3.1,
 * "empty on CHAIRPERSON/ADMIN means all tracks"; s2, "CHAIRPERSON sends across
 * tracks"). A populated list on an admin is leftover data from a promotion,
 * not a restriction. Pinned in tests/integration/auth.test.ts.
 *
 * An untracked campaign (campaigns.track_id is nullable, ON DELETE SET NULL)
 * is cross-cutting: denied to a lead, allowed to ADMIN/CHAIRPERSON. The other
 * default would hand every untracked campaign to every lead.
 */
export function isWithinTrackScope(
  user: { role: UserRole; trackIds: string[] },
  resourceTrackId: string | null | undefined
): boolean {
  if (user.role === "ADMIN" || user.role === "CHAIRPERSON") return true;
  if (!resourceTrackId) return false;
  return user.trackIds.includes(resourceTrackId);
}
