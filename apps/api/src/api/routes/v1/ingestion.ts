import { eq } from "drizzle-orm";
import { Router, type RequestHandler } from "express";
import multer from "multer";
import { z } from "zod";
import { campaigns } from "../../../db/schema.js";
import { asyncHandler } from "../../../lib/async-handler.js";
import {
  ConflictError,
  MalformedBodyError,
  NotFoundError,
  PayloadTooLargeError,
  UnsupportedMediaTypeError,
  ValidationError,
} from "../../../lib/errors.js";
import { CAMPAIGN_CONFLICT } from "../../../services/campaigns/crud.js";
import type { Database } from "../../../services/campaigns/ports.js";
import {
  IngestionError,
  ingestCampaignRecipients,
  removeRecipient,
} from "../../../services/ingestion/ingest-recipients.js";
import {
  MAX_UPLOAD_BYTES,
  UnsupportedUploadFormatError,
  UploadSizeExceededError,
} from "../../../services/ingestion/streaming-parser.js";
import { authorize, currentUser } from "../../middlewares/auth.js";
import { campaignTrackResolver } from "../../middlewares/campaign-scope.js";
import { uuidParam } from "../../middlewares/validate.js";
import type { V1RouterOptions } from "./types.js";

/**
 * /api/v1/campaigns/:id/recipients. Both routes are DRAFT-only.
 *
 *   POST   /upload          add a spreadsheet's recipients (PRD v1.1 s5.3)
 *   DELETE /:recipientId    remove one recipient, 204
 *
 * Upload takes ?mode=append (the default) or ?mode=replace, which swaps the
 * whole list for the file's. A replacement with no valid rows is a 400 and
 * leaves the existing list as it was.
 *
 * The upload is multipart/form-data with the spreadsheet in field `file`:
 * .csv or .xlsx, at most 4 MB (PRD v2 s5.4). Parsing, validation, dedup and
 * the upload-time suppression check are the ingestion service's (Mary, Contract 4); this route
 * receives the file, guards the request and returns the service's audit object
 * unchanged, 201.
 *
 * Middleware order is load-bearing:
 *   uuidParam    malformed id is a 400 before any query
 *   authorize    upload:create, track-scoped through the campaign
 *   limiter      per user, so after auth
 *   receiveFile  multer, memory storage, hard 4 MB cap: an oversized body is
 *                cut off at the limit, never buffered whole
 *   handler      file-type checks and the DRAFT pre-check BEFORE parsing, so
 *                no CPU is spent on a file that will be refused
 *
 * Buffering up to 4 MB in memory is deliberate: it is the MVP cap and fits the
 * serverless body limit; the parser streams from the buffer.
 */

const SUPPORTED_EXTENSIONS = [".csv", ".xlsx"] as const;
type SupportedExtension = (typeof SUPPORTED_EXTENSIONS)[number];

/** Every .xlsx is a ZIP archive, which always starts with these four bytes. */
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

// Cast because @types/multer resolves @types/express from the workspace root
// while the app resolves apps/api's copy: identical at runtime, two distinct
// Request types to the compiler.
const upload: RequestHandler = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
    // The request carries one file and nothing else of size.
    fields: 5,
    fieldSize: 1024,
    parts: 6,
    headerPairs: 50,
  },
}).single("file") as unknown as RequestHandler;

/** Runs multer and turns its failures into client errors. */
const receiveFile: RequestHandler = (req, res, next) => {
  upload(req, res, (err: unknown) => {
    if (!err) {
      next();
      return;
    }
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        next(new PayloadTooLargeError(`The file exceeds the ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB upload limit`));
        return;
      }
      next(new ValidationError(`Upload rejected: ${err.message}`, { code: err.code, field: err.field }));
      return;
    }
    // Anything else from multer/busboy is a multipart body that could not be read.
    next(new MalformedBodyError("The upload could not be read as multipart/form-data"));
  });
};

/** Last path segment only, no control characters, bounded: it is stored and shown in the audit. */
function safeFilename(original: string): string {
  const name = (original.split(/[\\/]/).pop() ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 255);
  return name || "upload";
}

function extensionOf(filename: string): SupportedExtension | null {
  const lower = filename.toLowerCase();
  return SUPPORTED_EXTENSIONS.find((ext) => lower.endsWith(ext)) ?? null;
}

/**
 * A cheap check that the bytes match the extension, so a renamed file is a
 * clear 415 rather than a parser failure. Not a security boundary: the parser
 * still treats every byte as untrusted.
 */
function contentMatches(ext: SupportedExtension, bytes: Buffer): boolean {
  if (ext === ".xlsx") return bytes.subarray(0, ZIP_MAGIC.length).equals(ZIP_MAGIC);
  // CSV is text: a NUL byte near the start means a binary file.
  return !bytes.subarray(0, 8192).includes(0);
}

/**
 * Fails fast with a proper status before the parse. The service repeats the
 * check under a row lock inside its transaction; this one only spares the CPU.
 */
async function assertDraft(db: Database, campaignId: string): Promise<void> {
  const [row] = await db.select({ status: campaigns.status }).from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
  if (!row) throw new NotFoundError("Campaign not found");
  if (row.status !== "DRAFT") {
    throw new ConflictError(`Recipients can only be uploaded to a DRAFT campaign; this one is ${row.status}.`, {
      reason: CAMPAIGN_CONFLICT.NOT_DRAFT,
      status: row.status,
    });
  }
}

/** Strict, so a mistyped mode is a 400 and never a silent append. */
const uploadQuery = z.object({ mode: z.enum(["append", "replace"]).default("append") }).strict();

/** The ingestion service's typed errors as client errors; anything else passes through. */
function toPublicError(err: unknown): unknown {
  if (!(err instanceof IngestionError)) return err;
  switch (err.code) {
    case "NOT_FOUND":
      return new NotFoundError(err.message);
    case "NOT_DRAFT":
      return new ConflictError("Recipients can only be changed while the campaign is a DRAFT.", {
        reason: CAMPAIGN_CONFLICT.NOT_DRAFT,
      });
    case "REPLACE_EMPTY":
      return new ValidationError("The file has no valid recipients, so the existing list was kept.", {
        reason: err.code,
        ...err.details?.counts,
        rowIssues: err.details?.rowIssues,
        rowIssuesTruncated: err.details?.rowIssuesTruncated,
      });
  }
}

export function createIngestionRouter({ deps, uploadLimiter }: V1RouterOptions): Router {
  // Mounted at /campaigns/:id/recipients, so :id comes from the parent.
  const router = Router({ mergeParams: true });
  const resolveTrack = campaignTrackResolver(deps.db);

  router.post(
    "/upload",
    uuidParam("id"),
    ...authorize("upload:create", resolveTrack),
    uploadLimiter,
    receiveFile,
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      const log = req.log.child({ campaignId });
      const { mode } = uploadQuery.parse(req.query);

      const file = req.file;
      if (!file) throw new ValidationError('Attach the spreadsheet as multipart field "file"', { field: "file" });
      if (file.size === 0) throw new ValidationError("The file is empty", { field: "file" });

      const filename = safeFilename(file.originalname);
      const ext = extensionOf(filename);
      if (!ext) {
        throw new UnsupportedMediaTypeError("Upload a .csv or .xlsx file", { accepted: SUPPORTED_EXTENSIONS });
      }
      if (!contentMatches(ext, file.buffer)) {
        throw new UnsupportedMediaTypeError(`The file's contents are not a valid ${ext} file`, {
          accepted: SUPPORTED_EXTENSIONS,
        });
      }

      await assertDraft(deps.db, campaignId);

      let result: Awaited<ReturnType<typeof ingestCampaignRecipients>>;
      try {
        result = await ingestCampaignRecipients(
          { campaignId, filename, source: file.buffer, uploadedBy: currentUser(req).id, mode },
          deps.db
        );
      } catch (err) {
        // multer already enforces the cap; the parser's own check is the backstop.
        if (err instanceof UploadSizeExceededError) throw new PayloadTooLargeError(err.message);
        if (err instanceof UnsupportedUploadFormatError) {
          throw new UnsupportedMediaTypeError("Upload a .csv or .xlsx file", { accepted: SUPPORTED_EXTENSIONS });
        }
        throw toPublicError(err);
      }

      // ids and sizes only: the audit's row issues contain addresses.
      log.info({ event: "upload.ingested", uploadId: result.uploadId, mode, bytes: file.size }, "Recipients uploaded");
      res.status(201).json(result);
    })
  );

  router.delete(
    "/:recipientId",
    uuidParam("id"),
    uuidParam("recipientId"),
    ...authorize("upload:create", resolveTrack),
    asyncHandler(async (req, res) => {
      const campaignId = req.params.id!;
      const recipientId = req.params.recipientId!;
      try {
        await removeRecipient(campaignId, recipientId, deps.db);
      } catch (err) {
        throw toPublicError(err);
      }
      req.log.info({ event: "recipient.removed", campaignId, recipientId }, "Recipient removed");
      res.status(204).end();
    })
  );

  return router;
}
