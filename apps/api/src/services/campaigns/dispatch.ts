import { and, eq, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { campaigns } from "../../db/schema.js";
import { ConflictError, NotFoundError, PublicError } from "../../lib/errors.js";
import { CHUNK_SIZE, planCampaignChunks } from "../ingestion/chunk-planner.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import { QSTASH_CONFIG } from "../../config/constants.js";
import { isSenderDomainAllowed } from "./control-config.js";
import type { ControlDeps, ControlSettings, Database, TestSendStore } from "./ports.js";
import { publishPlannedChunks } from "./publish-planned.js";
import { chunkSummary, countChunks, countRecipients, currentEpoch } from "./queries.js";

/**
 * POST /api/v1/campaigns/:id/dispatch (PRD v2 s3.2, DISPATCH_FLOW s1-2).
 *
 *   1. Preconditions: DRAFT, release gate, a test send of the current
 *      template version, at least one PENDING recipient.
 *   2. One transaction: lock the campaign, plan chunks (PLANNED), set SENDING.
 *   3. After commit: arm the watchdog, then publish PLANNED chunks.
 *   4. 202 with chunk count and ETA.
 *
 * Calling it again on a SENDING campaign that still has PLANNED chunks is the
 * documented "Retry dispatch" after a partial publish failure: it skips 1-2
 * and republishes only what is left.
 */

/** Machine-readable reasons for a 409, so the dashboard can say what to fix. */
export const DISPATCH_CONFLICT = {
  INVALID_STATUS: "INVALID_STATUS",
  ALREADY_DISPATCHED: "ALREADY_DISPATCHED",
  RELEASE_GATE: "RELEASE_GATE",
  SENDER_DOMAIN_NOT_ALLOWED: "SENDER_DOMAIN_NOT_ALLOWED",
  TEST_SEND_REQUIRED: "TEST_SEND_REQUIRED",
  NO_RECIPIENTS: "NO_RECIPIENTS",
  NO_SENDABLE_RECIPIENTS: "NO_SENDABLE_RECIPIENTS",
} as const;

export type DispatchConflictReason = (typeof DISPATCH_CONFLICT)[keyof typeof DISPATCH_CONFLICT];

const conflict = (reason: DispatchConflictReason, message: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { reason, ...extra });

/** PRD v2 s2: target p95 send-chunk duration, including cold start. */
export const HANDLER_P95_SECONDS = 15;

const FLOW = QSTASH_CONFIG.FLOW_CONTROL;

/**
 * QStash period strings ("1s", "2m", "1h") in seconds. Throws at import on any
 * other form, so a constants change can never silently skew the ETA.
 */
export function periodSeconds(period: string): number {
  const match = /^(\d+)([smh])$/.exec(period);
  if (!match) throw new Error(`Unsupported QStash flow-control period: ${period}`);
  const unit = { s: 1, m: 60, h: 3600 }[match[2] as "s" | "m" | "h"];
  return Number(match[1]) * unit;
}

const FLOW_PERIOD_SECONDS = periodSeconds(FLOW.PERIOD);

/**
 * Time to drain `chunks` messages through the shared flow-control key. Two
 * ceilings apply: at most `rate` activations per period, and at most
 * `parallelism` in flight, each taking up to the p95 handler duration. The
 * slower one sets the pace. It assumes this campaign has the key to itself,
 * so concurrent campaigns make it optimistic.
 */
export function estimateSeconds(chunks: number): number {
  if (!Number.isFinite(chunks) || chunks <= 0) return 0;
  const rateBound = (chunks / FLOW.RATE) * FLOW_PERIOD_SECONDS;
  const concurrencyBound = (chunks * HANDLER_P95_SECONDS) / FLOW.PARALLELISM;
  return Math.ceil(Math.max(rateBound, concurrencyBound));
}

export interface DispatchResult {
  campaignId: string;
  status: string;
  /** All chunks the campaign has. */
  chunkCount: number;
  /** Chunks this request moved to QUEUED. */
  publishedChunks: number;
  /** Recipients planned into chunks. */
  recipientCount: number;
  /** Recipients removed by the suppression list at planning time. */
  suppressedCount: number;
  estimatedSeconds: number;
  estimatedCompletionAt: string;
  watchdogArmed: boolean;
}

function assertReleaseGate(settings: ControlSettings): void {
  if (settings.enforceReleaseGate && !settings.dnsReleaseGatePassed) {
    throw conflict(
      DISPATCH_CONFLICT.RELEASE_GATE,
      "The DNS release gate has not passed: SPF, DKIM and DMARC must be verified for the sender domain before production dispatch."
    );
  }
  if (!isSenderDomainAllowed(settings.senderEmail, settings.allowedSenderDomains)) {
    throw conflict(DISPATCH_CONFLICT.SENDER_DOMAIN_NOT_ALLOWED, "The sender address is not on an allowed sender domain.");
  }
}

async function assertTestSent(store: TestSendStore, campaignId: string, templateVersionId: string): Promise<void> {
  let record;
  try {
    record = await store.find(campaignId, templateVersionId);
  } catch (err) {
    // Unknown is not "no": report an outage rather than demand a test send
    // that would not help.
    throw new PublicError({
      status: 503,
      code: "PROVIDER_UNAVAILABLE",
      message: "Could not verify the test send right now. Try again shortly.",
      details: { reason: "TEST_SEND_STORE_UNAVAILABLE" },
      expected: true,
      cause: err,
    });
  }
  if (!record) {
    throw conflict(
      DISPATCH_CONFLICT.TEST_SEND_REQUIRED,
      "Send a test email of the current template version before dispatching.",
      { templateVersionId }
    );
  }
}

/** Steps 1-2. Returns once the campaign is SENDING with its chunks PLANNED. */
async function planAndLaunch(
  campaignId: string,
  deps: ControlDeps,
  log: Logger,
  user: AuthenticatedUser,
  testedVersionId: string
): Promise<void> {
  const plan = await deps.db.transaction(async (tx) => {
    // Serialises concurrent dispatches of this campaign. Everything below runs
    // on `tx`: the pool may hold a single connection, so touching the pool
    // here would wait on ourselves.
    const [locked] = await tx
      .select({ status: campaigns.status, templateVersionId: campaigns.templateVersionId })
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .for("update");

    if (!locked) throw new NotFoundError("Campaign not found");
    if (locked.status === "SENDING") {
      throw conflict(DISPATCH_CONFLICT.ALREADY_DISPATCHED, "This campaign has already been dispatched.");
    }
    if (locked.status !== "DRAFT") {
      throw conflict(DISPATCH_CONFLICT.INVALID_STATUS, `A ${locked.status} campaign cannot be dispatched.`, {
        status: locked.status,
      });
    }
    // The test-send check ran before the lock; the template may have been
    // swapped since. Only the version that was tested may go out.
    if (locked.templateVersionId !== testedVersionId) {
      throw conflict(
        DISPATCH_CONFLICT.TEST_SEND_REQUIRED,
        "The template changed after the test send. Send a new test email before dispatching.",
        { templateVersionId: locked.templateVersionId }
      );
    }

    if ((await countRecipients(tx, campaignId, "PENDING")) === 0) {
      throw conflict(DISPATCH_CONFLICT.NO_RECIPIENTS, "The campaign has no pending recipients.");
    }

    // Mary's planner opens its own transaction; given ours, drizzle runs it as
    // a savepoint inside this one, so planning and the status flip commit or
    // roll back together (PRD v2 s3.2 step 2). It needs no more than the
    // query API, which the transaction handle shares with the pool.
    const result = await planCampaignChunks(campaignId, CHUNK_SIZE, tx as unknown as Database);

    if ((await countChunks(tx, campaignId, "PLANNED")) === 0) {
      // Every pending recipient is suppressed. Rolling back leaves the
      // campaign exactly as it was; the planner re-applies the suppression on
      // any later attempt, and the send-time recheck covers it regardless.
      throw conflict(
        DISPATCH_CONFLICT.NO_SENDABLE_RECIPIENTS,
        "Every pending recipient is on the suppression list.",
        { suppressedCount: result.suppressedRecipientsCount }
      );
    }

    await tx
      .update(campaigns)
      .set({ status: "SENDING", updatedAt: sql`now()` })
      .where(and(eq(campaigns.id, campaignId), eq(campaigns.status, "DRAFT")));

    return result;
  });

  // No dispatched_by/at columns: the structured log is the audit record.
  log.info(
    {
      event: "campaign.dispatched",
      userId: user.id,
      templateVersionId: testedVersionId,
      plannedChunks: plan.chunkCount,
      plannedRecipients: plan.plannedRecipientsCount,
      suppressedRecipients: plan.suppressedRecipientsCount,
    },
    "Campaign dispatched"
  );
}

/** Steps 3-4. Safe to repeat: the watchdog and every chunk carry stable dedup IDs. */
async function publishAndReport(campaignId: string, deps: ControlDeps, log: Logger): Promise<DispatchResult> {
  // Watchdog first (PRD v2 s3.2 sequence): if the chunk publish then fails
  // part-way, the watchdog already exists to republish what stayed PLANNED.
  const epoch = await currentEpoch(deps.db, campaignId);
  let watchdogArmed = true;
  try {
    await deps.watchdog.arm(campaignId, epoch);
  } catch (err) {
    // Not fatal: the chunks still go out, and the hourly safety-net schedule
    // revives campaigns whose watchdog was never created (PRD v2 s3.2 step 5).
    watchdogArmed = false;
    log.error({ err, epoch }, "Could not arm the watchdog; relying on the safety-net schedule");
  }

  const outcome = await publishPlannedChunks(campaignId, deps, log);

  const [campaign] = await deps.db
    .select({ status: campaigns.status })
    .from(campaigns)
    .where(eq(campaigns.id, campaignId))
    .limit(1);
  const summary = await chunkSummary(deps.db, campaignId);
  const suppressedCount = await countRecipients(deps.db, campaignId, "SUPPRESSED");

  const remaining =
    summary.chunks.PLANNED + summary.chunks.QUEUED + summary.chunks.SENDING + summary.chunks.RETRY;
  const estimatedSeconds = estimateSeconds(remaining);

  return {
    campaignId,
    status: campaign?.status ?? "SENDING",
    chunkCount: summary.totalChunks,
    publishedChunks: outcome.publishedChunks,
    recipientCount: summary.totalPlannedRecipients,
    suppressedCount,
    estimatedSeconds,
    estimatedCompletionAt: new Date(deps.clock.now().getTime() + estimatedSeconds * 1000).toISOString(),
    watchdogArmed,
  };
}

export async function dispatchCampaign(
  campaignId: string,
  user: AuthenticatedUser,
  deps: ControlDeps,
  log: Logger
): Promise<DispatchResult> {
  const [campaign] = await deps.db
    .select({ status: campaigns.status, templateVersionId: campaigns.templateVersionId })
    .from(campaigns)
    .where(eq(campaigns.id, campaignId))
    .limit(1);

  if (!campaign) throw new NotFoundError("Campaign not found");

  if (campaign.status === "SENDING") {
    if ((await countChunks(deps.db, campaignId, "PLANNED")) > 0) {
      log.info({ event: "campaign.dispatch_retried", userId: user.id }, "Republishing PLANNED chunks of an incomplete dispatch");
      return publishAndReport(campaignId, deps, log);
    }
    throw conflict(DISPATCH_CONFLICT.ALREADY_DISPATCHED, "This campaign has already been dispatched.");
  }

  if (campaign.status !== "DRAFT") {
    throw conflict(DISPATCH_CONFLICT.INVALID_STATUS, `A ${campaign.status} campaign cannot be dispatched.`, {
      status: campaign.status,
    });
  }

  assertReleaseGate(deps.settings);
  await assertTestSent(deps.testSends, campaignId, campaign.templateVersionId);
  await planAndLaunch(campaignId, deps, log, user, campaign.templateVersionId);
  return publishAndReport(campaignId, deps, log);
}
