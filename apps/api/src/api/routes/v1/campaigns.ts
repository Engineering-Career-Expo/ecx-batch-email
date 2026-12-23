import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { campaignStatusEnum, recipientStatusEnum } from "../../../db/schema.js";
import { asyncHandler } from "../../../lib/async-handler.js";
import { ForbiddenError } from "../../../lib/errors.js";
import {
  decodeCursor,
  positionCursorSchema,
  timestampCursorSchema,
} from "../../../lib/keyset-cursor.js";
import {
  createCampaign,
  deleteCampaign,
  getCampaign,
  listCampaigns,
  listRecipients,
  updateCampaign,
} from "../../../services/campaigns/crud.js";
import {
  cancelCampaign,
  pauseCampaign,
  resumeCampaign,
  retryFailedChunks,
} from "../../../services/campaigns/lifecycle.js";
import { authorize, currentUser, requireRole } from "../../middlewares/auth.js";
import { campaignTrackResolver } from "../../middlewares/campaign-scope.js";
import { isWithinTrackScope } from "../../middlewares/permissions.js";
import { uuidParam, validateBody } from "../../middlewares/validate.js";
import { createDispatchRouter } from "./dispatch.js";
import { createIngestionRouter } from "./ingestion.js";
import type { V1RouterOptions } from "./types.js";

/**
 * /api/v1/campaigns. Bearer auth is mounted on THIS router, not on the
 * /api/v1 prefix: the webhook receiver and the public unsubscribe endpoint
 * share that prefix and must stay unauthenticated (PRD v2 s9.5).
 *
 * CRUD (PRD v1.1 s5.3):
 *   GET    /                  list; a TRACK_LEAD sees only their tracks
 *   POST   /                  create (track scope from the validated body)
 *   GET    /:id               detail + live counters, polled by the monitor
 *   PATCH  /:id               DRAFT-only edit
 *   DELETE /:id               DRAFT-only delete
 *   GET    /:id/recipients    recipients by status, in file order
 *
 * Lifecycle status codes: 202 when the call queued work (resume, retry-failed),
 * 200 for a state change alone (pause, cancel) or an idempotent repeat.
 *
 * Rate limiting: resume and retry-failed publish to QStash, so they share the
 * per-user dispatch budget. Pause and cancel are never throttled: they are
 * how a user stops sending, and must work however often they are pressed.
 *
 * Query and body schemas are strict: an unknown key is a 400, not ignored.
 */

const pageLimit = (fallback: number) => z.coerce.number().int().min(1).max(100).default(fallback);
const cursorParam = z.string().min(1).max(512).optional();

const listQuery = z
  .object({
    status: z.enum(campaignStatusEnum.enumValues).optional(),
    trackId: z.string().uuid().optional(),
    limit: pageLimit(25),
    cursor: cursorParam,
  })
  .strict();

const recipientsQuery = z
  .object({
    status: z.enum(recipientStatusEnum.enumValues).optional(),
    limit: pageLimit(50),
    cursor: cursorParam,
  })
  .strict();

const name = z.string().trim().min(1).max(200);

/**
 * An optional sender field. Omitted, null or blank all mean "use the default",
 * so a form can send its empty inputs as "" without tripping validation.
 */
const optionalSenderField = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? null : value),
    schema.nullable().default(null)
  );

/**
 * Lower-casing for the DB check happens in the service. RFC 5321 caps a path
 * at 256 octets including the angle brackets, so 254 for the address itself.
 */
const senderEmail = z.string().trim().max(254).email();

const createBody = z
  .object({
    name,
    templateId: z.string().uuid(),
    // Omitted or null: an untracked, cross-cutting campaign (ADMIN/CHAIRPERSON only).
    trackId: z.string().uuid().nullable().default(null),
    // Omitted: DEFAULT_SENDER_NAME / DEFAULT_SENDER_EMAIL apply.
    fromName: optionalSenderField(
      z
        .string()
        .trim()
        .max(100)
        // The name goes into the From header: a CR/LF there is header injection.
        .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "must not contain control characters")
    ),
    fromEmail: optionalSenderField(senderEmail),
    // Omitted: the track's default reply-to, if it has one.
    replyToEmail: optionalSenderField(senderEmail),
  })
  .strict();

const updateBody = z
  .object({
    name: name.optional(),
    templateId: z.string().uuid().optional(),
    trackId: z.string().uuid().nullable().optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: "Provide at least one field to update" });

/**
 * Moving a campaign to another track needs scope on BOTH tracks: authorize()
 * has already checked the current one, this checks the destination. Without
 * it a lead could hand their campaign to a track they cannot see.
 */
const requireDestinationTrackScope: RequestHandler = (req, _res, next) => {
  const body = req.body as z.infer<typeof updateBody>;
  if (body.trackId !== undefined && !isWithinTrackScope(currentUser(req), body.trackId)) {
    next(new ForbiddenError("You cannot move a campaign to a track you are not assigned to"));
    return;
  }
  next();
};

export function createCampaignsRouter(options: V1RouterOptions): Router {
  const { deps, requireAuth, dispatchLimiter } = options;
  const router = Router();
  const resolveTrack = campaignTrackResolver(deps.db);
  const read = [uuidParam("id"), ...authorize("campaign:read", resolveTrack)];
  const control = [uuidParam("id"), ...authorize("campaign:control", resolveTrack)];

  router.use(requireAuth);
  router.use("/:id", createDispatchRouter(options));
  router.use("/:id/recipients", createIngestionRouter(options));

  // --- CRUD ----------------------------------------------------------------

  router.get(
    "/",
    // Not authorize(): the permission is track-scoped, and a list has no single
    // track. Scope is applied inside the query instead (auth.ts, authorize).
    requireRole("campaign:read"),
    asyncHandler(async (req, res) => {
      const query = listQuery.parse(req.query);
      res.status(200).json(
        await listCampaigns(deps.db, currentUser(req), {
          status: query.status,
          trackId: query.trackId,
          limit: query.limit,
          cursor: query.cursor ? decodeCursor(query.cursor, timestampCursorSchema) : undefined,
        })
      );
    })
  );

  router.post(
    "/",
    // Validated first, so the scope check reads a trackId that is known-good.
    validateBody(createBody),
    ...authorize("campaign:write", (req) => (req.body as z.infer<typeof createBody>).trackId),
    asyncHandler(async (req, res) => {
      const body = req.body as z.infer<typeof createBody>;
      const campaign = await createCampaign(
        deps.db,
        currentUser(req),
        body,
        { allowedSenderDomains: deps.settings.allowedSenderDomains },
        req.log
      );
      res.status(201).json({ campaign });
    })
  );

  router.get(
    "/:id",
    ...read,
    asyncHandler(async (req, res) => {
      // Polled every few seconds while sending; must never be served stale.
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({ campaign: await getCampaign(deps.db, req.params.id!) });
    })
  );

  router.patch(
    "/:id",
    uuidParam("id"),
    validateBody(updateBody),
    ...authorize("campaign:write", resolveTrack),
    requireDestinationTrackScope,
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      const body = req.body as z.infer<typeof updateBody>;
      const campaign = await updateCampaign(deps.db, campaignId, body, req.log.child({ campaignId }));
      res.status(200).json({ campaign });
    })
  );

  router.delete(
    "/:id",
    uuidParam("id"),
    ...authorize("campaign:write", resolveTrack),
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      await deleteCampaign(deps.db, campaignId, req.log.child({ campaignId }));
      res.status(204).end();
    })
  );

  router.get(
    "/:id/recipients",
    ...read,
    asyncHandler(async (req, res) => {
      const query = recipientsQuery.parse(req.query);
      res.status(200).json(
        await listRecipients(deps.db, req.params.id!, {
          status: query.status,
          limit: query.limit,
          cursor: query.cursor ? decodeCursor(query.cursor, positionCursorSchema) : undefined,
        })
      );
    })
  );

  // --- Lifecycle -----------------------------------------------------------

  router.post(
    "/:id/pause",
    ...control,
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      res.status(200).json(await pauseCampaign(campaignId, currentUser(req), deps, req.log.child({ campaignId })));
    })
  );

  router.post(
    "/:id/resume",
    ...control,
    dispatchLimiter,
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      const { result, accepted } = await resumeCampaign(campaignId, currentUser(req), deps, req.log.child({ campaignId }));
      res.status(accepted ? 202 : 200).json(result);
    })
  );

  router.post(
    "/:id/cancel",
    ...control,
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      res.status(200).json(await cancelCampaign(campaignId, currentUser(req), deps, req.log.child({ campaignId })));
    })
  );

  router.post(
    "/:id/retry-failed",
    ...control,
    dispatchLimiter,
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      res.status(202).json(await retryFailedChunks(campaignId, currentUser(req), deps, req.log.child({ campaignId })));
    })
  );

  return router;
}
