import type { UserRole } from "../../types/auth.js";

/**
 * The authorization matrix, as data.
 *
 * Every rule lives here, so the answer to "who can cancel a campaign?" is one
 * lookup rather than a grep for `role ===` across seven route files. Route
 * files declare the permission they need; none of them know about roles.
 *
 * The docs state only three rules (DATABASE_SCHEMA.md s2): "only ADMIN may
 * remove suppression rows and use admin controls; CHAIRPERSON sends across
 * tracks; TRACK_LEAD only for assigned tracks." Everything else below is a
 * reasonable reading of those, and is the thing to review with the team.
 */
export interface PermissionRule {
  readonly roles: readonly UserRole[];
  /**
   * When true, passing the role check is not enough: the acting user must also
   * be in scope for the resource's track. See requireTrackScope.
   */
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
  // Track-scoped: a lead may edit their own track's templates, not the shared
  // master ones (templates.track_id NULL = generic, so scope denies leads).
  "template:write": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: true },

  // The suppression list is global: an address suppressed for one track must
  // not be emailed by another, so every role can read it.
  "suppression:read": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: false },
  // Adding only ever STOPS mail, so it is safe in any hand. Removing re-enables
  // mail to someone who bounced or opted out, which is why that one is ADMIN.
  "suppression:create": { roles: ["ADMIN", "CHAIRPERSON", "TRACK_LEAD"], trackScoped: false },
  // "only ADMIN may remove suppression rows" — removal re-enables mail to
  // someone who bounced, complained or opted out, so it is the most
  // consequential action in the system.
  "suppression:remove": { roles: ["ADMIN"], trackScoped: false },

  // "...and use admin controls", e.g. pausing the resend-global flow key.
  "admin:killswitch": { roles: ["ADMIN"], trackScoped: false },
} as const satisfies Record<string, PermissionRule>;

export type Permission = keyof typeof PERMISSIONS;

export const permissionRule = (permission: Permission): PermissionRule => PERMISSIONS[permission];

export const roleHasPermission = (role: UserRole, permission: Permission): boolean =>
  (PERMISSIONS[permission].roles as readonly UserRole[]).includes(role);

/**
 * Track scope.
 *
 * An empty users.track_ids on ADMIN/CHAIRPERSON means "all tracks"
 * (DATABASE_SCHEMA.md s3.1), so they are never track-limited. A TRACK_LEAD is
 * limited to their assigned tracks.
 *
 * campaigns.track_id is nullable (ON DELETE SET NULL), and a campaign with no
 * track is cross-cutting: a TRACK_LEAD has no claim to it, while
 * ADMIN/CHAIRPERSON do. Defaulting the other way would let any track lead act
 * on every untracked campaign.
 */
export function isWithinTrackScope(
  user: { role: UserRole; trackIds: string[] },
  resourceTrackId: string | null | undefined
): boolean {
  if (user.role === "ADMIN" || user.role === "CHAIRPERSON") return true;
  if (!resourceTrackId) return false;
  return user.trackIds.includes(resourceTrackId);
}
