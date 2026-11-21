import type { Request, RequestHandler } from "express";
import { eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { ForbiddenError, UnauthorizedError } from "../../lib/errors.js";
import { verifyAccessToken } from "../../lib/tokens.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import { type Permission, isWithinTrackScope, permissionRule, roleHasPermission } from "./permissions.js";

export type { AuthenticatedUser };

/** A user row as the auth layer needs it, including the revocation fields. */
export interface AuthPrincipal extends AuthenticatedUser {
  tokenVersion: number;
  isActive: boolean;
}

export type UserLoader = (userId: string) => Promise<AuthPrincipal | null>;

/** Default loader: one indexed primary-key lookup. */
export const loadUserFromDb: UserLoader = async (userId) => {
  const [row] = await db
    .select({
      id: users.id,
      email: users.email,
      fullName: users.fullName,
      role: users.role,
      trackIds: users.trackIds,
      tokenVersion: users.tokenVersion,
      isActive: users.isActive,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  return row ?? null;
};

/**
 * Bearer authentication.
 *
 * Mount this PER ROUTER, never on the /api/v1 prefix: PRD v2 s9.5 exempts the
 * Svix webhook receiver and the public one-click unsubscribe endpoint, and both
 * live under /api/v1. Blanket-mounting would break unsubscribe from every mail
 * client.
 *
 * The user row is loaded on every request rather than trusted from the token,
 * which is what makes two things work: incrementing users.token_version revokes
 * every session instantly, and deactivating a user takes effect immediately.
 *
 * The loader is injectable so authorization can be tested without a database.
 */
export function createRequireAuth(loadUser: UserLoader = loadUserFromDb): RequestHandler {
  return (req, _res, next) => {
    const header = req.header("authorization") ?? "";
    const [scheme, token] = header.split(" ");

    if (scheme?.toLowerCase() !== "bearer" || !token) {
      next(new UnauthorizedError("Missing bearer token"));
      return;
    }

    verifyAccessToken(token)
      .then(async (claims) => {
        if (!claims) throw new UnauthorizedError("Invalid or expired token");

        const user = await loadUser(claims.sub);
        if (!user) throw new UnauthorizedError("Account no longer exists");
        if (!user.isActive) throw new UnauthorizedError("Account is deactivated");

        // Stale token_version means the session was revoked after this token
        // was issued — a password change, a role change, or a forced logout.
        if (user.tokenVersion !== claims.tv) throw new UnauthorizedError("Session has been revoked");

        req.user = {
          id: user.id,
          email: user.email,
          fullName: user.fullName,
          role: user.role,
          trackIds: user.trackIds,
        };
        req.log = req.log.child({ userId: user.id, role: user.role });
        next();
      })
      .catch(next);
  };
}

/** The app-wide instance. Tests build their own with a fake loader. */
export const requireAuth: RequestHandler = createRequireAuth();

/** Reads req.user, or fails loudly if requireAuth was not mounted first. */
export function currentUser(req: Request): AuthenticatedUser {
  if (!req.user) {
    throw new Error("currentUser() called on a route without requireAuth mounted");
  }
  return req.user;
}

/**
 * Role check for a named permission. The route declares what it needs; the
 * matrix in permissions.ts decides who has it.
 */
export function requireRole(permission: Permission): RequestHandler {
  return (req, _res, next) => {
    const user = req.user;
    if (!user) {
      next(new UnauthorizedError("Authentication required"));
      return;
    }

    if (!roleHasPermission(user.role, permission)) {
      req.log.warn({ permission, role: user.role }, "Denied: role lacks permission");
      next(new ForbiddenError(`Your role cannot perform ${permission}`));
      return;
    }

    next();
  };
}

/**
 * Track-scope check, for permissions whose rule is trackScoped.
 *
 * Takes a resolver because the resource's track is only known after a lookup
 * (a campaign id in the path, a track id in the body). Resolving to null means
 * an untracked resource, which only ADMIN/CHAIRPERSON may act on.
 */
export function requireTrackScope(
  permission: Permission,
  resolveTrackId: (req: Request) => Promise<string | null> | string | null
): RequestHandler {
  return (req, _res, next) => {
    const user = req.user;
    if (!user) {
      next(new UnauthorizedError("Authentication required"));
      return;
    }

    if (!permissionRule(permission).trackScoped) {
      next();
      return;
    }

    Promise.resolve(resolveTrackId(req))
      .then((trackId) => {
        if (!isWithinTrackScope(user, trackId)) {
          req.log.warn({ permission, trackId, userTrackIds: user.trackIds }, "Denied: outside track scope");
          throw new ForbiddenError("This resource belongs to a track you are not assigned to");
        }
        next();
      })
      .catch(next);
  };
}

/**
 * Convenience: role check and track scope in one mount.
 *
 * A track-scoped permission REQUIRES a resolver. Returning the role check
 * alone for one would fail open: TRACK_LEAD holds campaign:write and
 * campaign:dispatch in the matrix, so the mount would admit a lead for every
 * track's campaigns while the rule still claimed to be trackScoped. Nothing at
 * runtime would say so, so the mistake is made loud at mount time instead —
 * this throws while the router is being built, not on the request it would
 * have wrongly allowed.
 *
 * A route that genuinely wants the role check on its own (a list endpoint that
 * filters by track inside its own query, say) mounts requireRole directly,
 * which states that intent in the route file.
 */
export const authorize = (
  permission: Permission,
  resolveTrackId?: (req: Request) => Promise<string | null> | string | null
): RequestHandler[] => {
  if (resolveTrackId) {
    return [requireRole(permission), requireTrackScope(permission, resolveTrackId)];
  }

  if (permissionRule(permission).trackScoped) {
    throw new Error(
      `authorize("${permission}") needs a track resolver: the permission is track-scoped, so without ` +
        `one the scope check would be skipped and a TRACK_LEAD would pass for every track. Pass a ` +
        `resolver, or mount requireRole("${permission}") if this route is deliberately unscoped.`
    );
  }

  return [requireRole(permission)];
};
