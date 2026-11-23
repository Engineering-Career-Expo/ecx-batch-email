import type { userRoleEnum } from "../db/schema.js";

export type UserRole = (typeof userRoleEnum.enumValues)[number]; // ADMIN | CHAIRPERSON | TRACK_LEAD

/**
 * The authenticated principal attached to a request by requireAuth.
 *
 * Deliberately NOT read from the JWT beyond `id`: role and trackIds come from
 * the users row on every request, so a role change or deactivation takes effect
 * immediately instead of waiting out the token's 8h TTL.
 */
export interface AuthenticatedUser {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  /** Empty for ADMIN/CHAIRPERSON, which means "all tracks". */
  trackIds: string[];
}
