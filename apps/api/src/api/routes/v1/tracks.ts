import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../../lib/async-handler.js";
import { listTracks } from "../../../services/tracks/queries.js";
import { currentUser, requireRole } from "../../middlewares/auth.js";
import type { V1RouterOptions } from "./types.js";

/**
 * /api/v1/tracks. Read-only: tracks are set up by an admin outside the app.
 *
 *   GET /    active tracks the user can put a campaign on, for the
 *            new-campaign form's track picker
 *
 * Every role holds track:read; the track scope is applied in the service.
 * No query parameters, and like every other list an unknown one is a 400.
 */

const listQuery = z.object({}).strict();

export function createTracksRouter({ deps, requireAuth }: V1RouterOptions): Router {
  const router = Router();

  router.use(requireAuth, requireRole("track:read"));

  router.get(
    "/",
    asyncHandler(async (req, res) => {
      listQuery.parse(req.query);
      res.status(200).json(await listTracks(deps.db, currentUser(req)));
    })
  );

  return router;
}
