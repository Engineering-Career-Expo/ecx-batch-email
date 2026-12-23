import { Router } from "express";
import { z } from "zod";
import { templateStatusEnum } from "../../../db/schema.js";
import { asyncHandler } from "../../../lib/async-handler.js";
import { getTemplate, listTemplates, previewTemplate } from "../../../services/templates/queries.js";
import { currentUser, requireRole } from "../../middlewares/auth.js";
import { uuidParam, validateBody } from "../../middlewares/validate.js";
import type { V1RouterOptions } from "./types.js";

/**
 * /api/v1/templates. Read-only for now: the five catalog templates are loaded
 * by `npm run templates:seed`, and template editing is not built yet.
 *
 *   GET  /               templates a campaign can use (PUBLISHED by default);
 *                        ?trackId= narrows to those a campaign on that track can pin
 *   GET  /:id            one template with its latest version's variables
 *   POST /:id/preview    render the latest version with sample data
 *
 * Every role holds template:read. Track scope is applied in the service:
 * a lead sees template-wide templates plus their own tracks', and a template
 * they cannot see is a 404 (services/templates/queries.ts).
 *
 * Preview is a POST because it carries sample data, not because it changes
 * anything. It only runs Handlebars over stored HTML, so it is not throttled.
 */

const listQuery = z
  .object({
    status: z.enum(templateStatusEnum.enumValues).optional(),
    trackId: z.string().uuid().optional(),
  })
  .strict();

/** Spreadsheet-cell-shaped values, capped so a preview cannot be made expensive. */
const MAX_SAMPLE_KEYS = 100;
const sampleValue = z.union([z.string().max(5_000), z.number(), z.boolean(), z.null()]);

const previewBody = z
  .object({
    sampleData: z
      .record(z.string().min(1).max(100), sampleValue)
      .refine((data) => Object.keys(data).length <= MAX_SAMPLE_KEYS, {
        message: `sampleData may have at most ${MAX_SAMPLE_KEYS} fields`,
      })
      .optional(),
    recipient: z
      .object({
        fullName: z.string().trim().max(200).optional(),
        email: z.string().trim().toLowerCase().email().max(320).optional(),
      })
      .strict()
      .optional(),
    // Omitted: the template's own track. Null: no track branding.
    trackId: z.string().uuid().nullable().optional(),
  })
  .strict();

export function createTemplatesRouter(options: V1RouterOptions): Router {
  const { deps, requireAuth } = options;
  const router = Router();

  router.use(requireAuth, requireRole("template:read"));

  router.get(
    "/",
    asyncHandler(async (req, res) => {
      const query = listQuery.parse(req.query);
      res.status(200).json(await listTemplates(deps.db, currentUser(req), query));
    })
  );

  router.get(
    "/:id",
    uuidParam("id"),
    asyncHandler(async (req, res) => {
      res.status(200).json(await getTemplate(deps.db, currentUser(req), req.params.id as string));
    })
  );

  router.post(
    "/:id/preview",
    uuidParam("id"),
    validateBody(previewBody),
    asyncHandler(async (req, res) => {
      const body = req.body as z.infer<typeof previewBody>;
      res.status(200).json(await previewTemplate(deps.db, currentUser(req), req.params.id as string, body));
    })
  );

  return router;
}
