import { and, eq, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { QSTASH_CONFIG } from "../../config/constants.js";
import { campaigns } from "../../db/schema.js";
import { ConflictError, NotFoundError } from "../../lib/errors.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import { resolveSender, type CampaignSenderFields } from "../email/sender.js";
import { CHUNK_SIZE, planCampaignChunks } from "../ingestion/chunk-planner.js";
import { findMissingRequiredVariables, type MissingVariable } from "../templates/required-variables.js";
import { isSenderDomainAllowed } from "./control-config.js";
import type { ControlDeps, ControlSettings, Database } from "./ports.js";
import { armWatchdogAndPublish } from "./publish-planned.js";
import { chunkSummary, countChunks, countRecipients, currentEpoch, type CampaignStatus } from "./queries.js";

/**
 * POST /api/v1/campaigns/:id/dispatch (PRD v2 s3.2, DISPATCH_FLOW s1-2).
 *
 *   1. Preconditions: DRAFT, release gate, a test send of the current
 *      template version, at least one PENDING recipient, and a value for
 *      every required template variable on each of them.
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
  MISSING_REQUIRED_VARIABLES: "MISSING_REQUIRED_VARIABLES",
  NO_SENDABLE_RECIPIENTS: "NO_SENDABLE_RECIPIENTS",
} as const;

export type DispatchConflictReason = (typeof DISPATCH_CONFLICT)[keyof typeof DISPATCH_CONFLICT];

/**
 * One reason a dispatch would be refused. POST /dispatch throws it as a 409
 * (`details.reason` = code); GET /dispatch-preview lists every one that
 * applies. Both build them here, so the preview can never promise a dispatch
 * that the real call refuses, or word a refusal differently.
 */
export interface DispatchBlocker {
  code: DispatchConflictReason;
  message: string;
  details?: Record<string, unknown>;
}

const blocker = (code: DispatchConflictReason, message: string, details?: Record<string, unknown>): DispatchBlocker =>
  details === undefined ? { code, message } : { code, message, details };

export const dispatchBlockers = {
  invalidStatus: (status: CampaignStatus) =>
    blocker(DISPATCH_CONFLICT.INVALID_STATUS, `A ${status} campaign cannot be dispatched.`, { status }),
  alreadyDispatched: () => blocker(DISPATCH_CONFLICT.ALREADY_DISPATCHED, "This campaign has already been dispatched."),
  noRecipients: () => blocker(DISPATCH_CONFLICT.NO_RECIPIENTS, "The campaign has no pending recipients."),
  /** `variables` as findMissingRequiredVariables returns them: non-empty, most-missing first. */
  missingRequiredVariables: (variables: readonly MissingVariable[]) => {
    const [only] = variables;
    const message =
      variables.length === 1 && only
        ? `${only.missing} ${only.missing === 1 ? "recipient has" : "recipients have"} no value for ${only.name}.`
        : `Some recipients are missing required values: ${variables.map((v) => `${v.name} (${v.missing})`).join(", ")}.`;
    return blocker(DISPATCH_CONFLICT.MISSING_REQUIRED_VARIABLES, message, {
      variables: variables.map(({ name, missing }) => ({ name, missing })),
    });
  },
  noSendableRecipients: (suppressedCount: number) =>
    blocker(DISPATCH_CONFLICT.NO_SENDABLE_RECIPIENTS, "Every pending recipient is on the suppression list.", {
      suppressedCount,
    }),
};

const refuse = (b: DispatchBlocker) => new ConflictError(b.message, { reason: b.code, ...b.details });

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
  /** SENDING, or PAUSED / CANCELLED when a control landed while this request was publishing. */
  status: CampaignStatus;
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

/**
 * The DNS release gate, then the domain of the address this campaign will
 * really send from: its own from_email, or the default. Empty when both pass.
 */
export function releaseGateBlockers(settings: ControlSettings, campaign: CampaignSenderFields): DispatchBlocker[] {
  const found: DispatchBlocker[] = [];
  if (settings.enforceReleaseGate && !settings.dnsReleaseGatePassed) {
    found.push(
      blocker(
        DISPATCH_CONFLICT.RELEASE_GATE,
        "The DNS release gate has not passed: SPF, DKIM and DMARC must be verified for the sender domain before production dispatch."
      )
    );
  }
  // The track's reply-to is irrelevant here: only the From address is gated.
  const { fromEmail } = resolveSender(campaign, null, { name: settings.senderName, email: settings.senderEmail });
  if (!isSenderDomainAllowed(fromEmail, settings.allowedSenderDomains)) {
    found.push(blocker(DISPATCH_CONFLICT.SENDER_DOMAIN_NOT_ALLOWED, "The sender address is not on an allowed sender domain."));
  }
  return found;
}

function assertReleaseGate(settings: ControlSettings, campaign: CampaignSenderFields): void {
  const [first] = releaseGateBlockers(settings, campaign);
  if (first) throw refuse(first);
}

/** The campaign columns the preconditions read, before and under the lock. */
export const TEST_GATE_COLUMNS = {
  status: campaigns.status,
  templateVersionId: campaigns.templateVersionId,
  testTemplateVersionId: campaigns.testTemplateVersionId,
  testSentAt: campaigns.testSentAt,
  fromName: campaigns.fromName,
  fromEmail: campaigns.fromEmail,
  replyToEmail: campaigns.replyToEmail,
};

/**
 * DISPATCH_FLOW s2 phase 1 step 3: test_sent_at is set and the tested version
 * is the campaign's current one. Revising the template therefore re-locks
 * dispatch until a new test is sent.
 */
export function testSendBlocker(campaign: {
  templateVersionId: string;
  testTemplateVersionId: string | null;
  testSentAt: Date | null;
}): DispatchBlocker | null {
  if (campaign.testSentAt !== null && campaign.testTemplateVersionId === campaign.templateVersionId) return null;
  return blocker(
    DISPATCH_CONFLICT.TEST_SEND_REQUIRED,
    campaign.testSentAt === null
      ? "Send a test email of the current template version before dispatching."
      : "The template changed after the test send. Send a new test email before dispatching.",
    { templateVersionId: campaign.templateVersionId }
  );
}

function assertTestSent(campaign: Parameters<typeof testSendBlocker>[0]): void {
  const found = testSendBlocker(campaign);
  if (found) throw refuse(found);
}

/** Steps 1-2. Returns once the campaign is SENDING with its chunks PLANNED. */
async function planAndLaunch(
  campaignId: string,
  deps: ControlDeps,
  log: Logger,
  user: AuthenticatedUser
): Promise<void> {
  const plan = await deps.db.transaction(async (tx) => {
    // Serialises concurrent dispatches of this campaign. Everything below runs
    // on `tx`: the pool may hold a single connection, so touching the pool
    // here would wait on ourselves.
    const [locked] = await tx
      .select(TEST_GATE_COLUMNS)
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .for("update");

    if (!locked) throw new NotFoundError("Campaign not found");
    if (locked.status === "SENDING") {
      throw refuse(dispatchBlockers.alreadyDispatched());
    }
    if (locked.status !== "DRAFT") {
      throw refuse(dispatchBlockers.invalidStatus(locked.status));
    }
    // Re-checked under the lock: the template may have been swapped since the
    // pre-check. Only the version that was tested may go out.
    assertTestSent(locked);

    if ((await countRecipients(tx, campaignId, "PENDING")) === 0) {
      throw refuse(dispatchBlockers.noRecipients());
    }

    // Under the lock, not in the pre-check: the template can be swapped for
    // one with stricter requirements after the sheet was uploaded, and the
    // renderer would send the gaps as empty strings.
    const missing = await findMissingRequiredVariables(tx, campaignId, locked.templateVersionId);
    if (missing.length > 0) {
      throw refuse(dispatchBlockers.missingRequiredVariables(missing));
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
      throw refuse(dispatchBlockers.noSendableRecipients(result.suppressedRecipientsCount));
    }

    await tx
      .update(campaigns)
      .set({ status: "SENDING", dispatchedBy: user.id, dispatchedAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(campaigns.id, campaignId), eq(campaigns.status, "DRAFT")));

    return { ...result, templateVersionId: locked.templateVersionId };
  });

  // dispatched_by / dispatched_at were written in the transaction; the log
  // line carries the planning detail the columns do not.
  log.info(
    {
      event: "campaign.dispatched",
      userId: user.id,
      templateVersionId: plan.templateVersionId,
      plannedChunks: plan.chunkCount,
      plannedRecipients: plan.plannedRecipientsCount,
      suppressedRecipients: plan.suppressedRecipientsCount,
    },
    "Campaign dispatched"
  );
}

/** Steps 3-4. Safe to repeat: the watchdog and every chunk carry stable dedup IDs. */
async function publishAndReport(campaignId: string, deps: ControlDeps, log: Logger): Promise<DispatchResult> {
  const epoch = await currentEpoch(deps.db, campaignId);
  const outcome = await armWatchdogAndPublish(campaignId, epoch, deps, log);

  // Read after publishing: a pause or cancel may have landed meanwhile, even
  // after the last page, which haltedAtStatus alone would not show.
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
    status: campaign?.status ?? outcome.haltedAtStatus ?? "SENDING",
    chunkCount: summary.totalChunks,
    publishedChunks: outcome.publishedChunks,
    recipientCount: summary.totalPlannedRecipients,
    suppressedCount,
    estimatedSeconds,
    estimatedCompletionAt: new Date(deps.clock.now().getTime() + estimatedSeconds * 1000).toISOString(),
    watchdogArmed: outcome.watchdogArmed,
  };
}

export async function dispatchCampaign(
  campaignId: string,
  user: AuthenticatedUser,
  deps: ControlDeps,
  log: Logger
): Promise<DispatchResult> {
  const [campaign] = await deps.db
    .select(TEST_GATE_COLUMNS)
    .from(campaigns)
    .where(eq(campaigns.id, campaignId))
    .limit(1);

  if (!campaign) throw new NotFoundError("Campaign not found");

  if (campaign.status === "SENDING") {
    if ((await countChunks(deps.db, campaignId, "PLANNED")) > 0) {
      log.info({ event: "campaign.dispatch_retried", userId: user.id }, "Republishing PLANNED chunks of an incomplete dispatch");
      return publishAndReport(campaignId, deps, log);
    }
    throw refuse(dispatchBlockers.alreadyDispatched());
  }

  if (campaign.status !== "DRAFT") {
    throw refuse(dispatchBlockers.invalidStatus(campaign.status));
  }

  assertReleaseGate(deps.settings, campaign);
  assertTestSent(campaign);
  await planAndLaunch(campaignId, deps, log, user);
  return publishAndReport(campaignId, deps, log);
}
