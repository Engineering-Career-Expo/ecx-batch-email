import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../../lib/async-handler.js";
import { decodeCursor } from "../../../services/suppression/list-query.js";
import {
  SUPPRESSION_REASONS,
  addManualSuppression,
  listSuppressions,
  removeSuppression,
} from "../../../services/suppression/suppression.js";
import { authorize, currentUser } from "../../middlewares/auth.js";
import { uuidParam } from "../../middlewares/validate.js";
import type { V1RouterOptions } from "./types.js";

/**
 * /api/v1/suppression (PRD v2 s6.3 item 5). Bearer auth on THIS router; the
 * /api/v1 prefix also carries the public unsubscribe endpoint.
 *
 *   GET    /       suppression:read     every role: the list is global, and an
 *                                       address suppressed for one track must
 *                                       not be mailed by another
 *   POST   /       suppression:create   every role: adding only stops mail
 *   DELETE /:id    suppression:remove   ADMIN only (DATABASE_SCHEMA s2)
 *
 * None of these is track-scoped, so authorize() needs no resolver.
 *
 * Schemas are strict: an unknown query or body key is a 400, not ignored. For
 * POST that is a guard, not tidiness — it stops a client sending
 * `reason: "HARD_BOUNCE"` and forging an automatic suppression's provenance.
 * Zod failures thrown here become 400s in publicErrorHandler.
 */

const listQuery = z
  .object({
    status: z.enum(["active", "removed", "all"]).default("active"),
    reason: z.enum(SUPPRESSION_REASONS).optional(),
    q: z.string().trim().min(1).max(254).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict();

const createBody = z
  .object({
    // Bounded here; sanitizeAndValidateEmail applies the RFC limits after trim.
    email: z.string().max(320),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export function createSuppressionRouter({ deps, requireAuth }: V1RouterOptions): Router {
  const router = Router();
  router.use(requireAuth);

  router.get(
    "/",
    ...authorize("suppression:read"),
    asyncHandler(async (req, res) => {
      const query = listQuery.parse(req.query);
      const page = await listSuppressions(deps.db, {
        status: query.status,
        reason: query.reason,
        q: query.q,
        limit: query.limit,
        cursor: query.cursor ? decodeCursor(query.cursor) : undefined,
      });
      res.status(200).json(page);
    })
  );

  router.post(
    "/",
    ...authorize("suppression:create"),
    asyncHandler(async (req, res) => {
      const body = createBody.parse(req.body ?? {});
      const user = currentUser(req);
      const result = await addManualSuppression(deps.db, { email: body.email, note: body.note, actorId: user.id }, req.log);
      // 201 for a new row; 200 when the address was already suppressed, so a
      // retry or double-submit is not an error.
      res.status(result.created ? 201 : 200).json(result);
    })
  );

  router.delete(
    "/:id",
    uuidParam("id"),
    ...authorize("suppression:remove"),
    asyncHandler(async (req, res) => {
      const item = await removeSuppression(deps.db, { id: req.params.id!, actorId: currentUser(req).id }, req.log);
      res.status(200).json({ item });
    })
  );

  return router;
}
