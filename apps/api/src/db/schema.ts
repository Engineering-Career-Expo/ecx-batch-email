import { pgTable, uuid, text, integer, boolean, timestamp, pgEnum, jsonb, index, uniqueIndex, check } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const userRoleEnum = pgEnum('user_role', ['ADMIN', 'CHAIRPERSON', 'TRACK_LEAD']);
export const campaignStatusEnum = pgEnum('campaign_status', ['DRAFT', 'SENDING', 'PAUSED', 'PAUSED_ERROR', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED']);
export const recipientStatusEnum = pgEnum('recipient_status', ['PENDING', 'SENT', 'DELIVERED', 'BOUNCED', 'COMPLAINED', 'SUPPRESSED', 'FAILED', 'CANCELLED']);
export const chunkStatusEnum = pgEnum('chunk_status', ['PLANNED', 'QUEUED', 'SENDING', 'RETRY', 'HELD', 'SENT', 'FAILED', 'CANCELLED', 'NEEDS_REVIEW']);
export const templateStatusEnum = pgEnum('template_status', ['DRAFT', 'PUBLISHED', 'ARCHIVED']);
export const uploadStatusEnum = pgEnum('upload_status', ['PROCESSING', 'COMPLETED', 'FAILED']);
export const suppressionReasonEnum = pgEnum('suppression_reason', ['HARD_BOUNCE', 'COMPLAINT', 'UNSUBSCRIBE', 'MANUAL']);

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull(),
  fullName: text('full_name').notNull(),
  role: userRoleEnum('role').notNull(),
  trackIds: uuid('track_ids').array().notNull().default([]),
  passwordHash: text('password_hash'),
  externalAuthId: text('external_auth_id').unique(),
  tokenVersion: integer('token_version').notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  emailLowerUnique: uniqueIndex('users_email_lower_unique').on(sql`lower(${t.email})`),
}));

export const tracks = pgTable('tracks', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  slug: text('slug').notNull().unique(),
  brandPrimaryColor: text('brand_primary_color').notNull(),
  logoUrl: text('logo_url'),
  defaultReplyTo: text('default_reply_to'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  brandPrimaryColorHexCheck: check(
    'tracks_brand_primary_color_hex_check',
    sql`${t.brandPrimaryColor} ~ '^#[0-9A-Fa-f]{6}$'`
  ),
}));

export const templates = pgTable('templates', {
  id: uuid('id').primaryKey().defaultRandom(),
  trackId: uuid('track_id').references(() => tracks.id, { onDelete: 'set null' }),
  slug: text('slug').unique(),
  name: text('name').notNull(),
  description: text('description'),
  subject: text('subject').notNull(),
  mjmlContent: text('mjml_content').notNull(),
  status: templateStatusEnum('status').notNull().default('DRAFT'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const templateVersions = pgTable('template_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  templateId: uuid('template_id').references(() => templates.id, { onDelete: 'cascade' }).notNull(),
  versionNumber: integer('version_number').notNull(),
  subject: text('subject').notNull(),
  mjmlContent: text('mjml_content').notNull(),
  compiledHtml: text('compiled_html').notNull(),
  variablesSchema: jsonb('variables_schema'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  templateVersionUnique: uniqueIndex('template_versions_template_version_unique').on(t.templateId, t.versionNumber),
}));

export const campaigns = pgTable('campaigns', {
  id: uuid('id').primaryKey().defaultRandom(),
  trackId: uuid('track_id').references(() => tracks.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  fromName: text('from_name'),
  fromEmail: text('from_email'),
  replyToEmail: text('reply_to_email'),
  templateVersionId: uuid('template_version_id').references(() => templateVersions.id, { onDelete: 'restrict' }).notNull(),
  status: campaignStatusEnum('status').notNull().default('DRAFT'),
  epoch: integer('epoch').notNull().default(0),
  totalRecipients: integer('total_recipients').notNull().default(0),
  sentCount: integer('sent_count').notNull().default(0),
  failedCount: integer('failed_count').notNull().default(0),
  lastError: text('last_error'),
  testSentAt: timestamp('test_sent_at', { withTimezone: true }),
  testSentBy: uuid('test_sent_by').references(() => users.id, { onDelete: 'set null' }),
  testTemplateVersionId: uuid('test_template_version_id').references(() => templateVersions.id, { onDelete: 'set null' }),
  dispatchedBy: uuid('dispatched_by').references(() => users.id, { onDelete: 'set null' }),
  dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
  pausedBy: uuid('paused_by').references(() => users.id, { onDelete: 'set null' }),
  cancelledBy: uuid('cancelled_by').references(() => users.id, { onDelete: 'set null' }),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  fromEmailLowerCheck: check(
    'campaigns_from_email_lower_check',
    sql`${t.fromEmail} is null or ${t.fromEmail} = lower(${t.fromEmail})`
  ),
  replyToEmailLowerCheck: check(
    'campaigns_reply_to_email_lower_check',
    sql`${t.replyToEmail} is null or ${t.replyToEmail} = lower(${t.replyToEmail})`
  ),
  activeStatusIdx: index('campaigns_active_status_idx')
    .on(t.status)
    .where(sql`${t.status} in ('SENDING', 'PAUSED', 'PAUSED_ERROR')`),
  createdByCreatedAtIdx: index('campaigns_created_by_created_at_idx')
    .on(t.createdBy, t.createdAt.desc()),
}));

export const uploads = pgTable('uploads', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id').references(() => campaigns.id, { onDelete: 'cascade' }).notNull(),
  filename: text('filename').notNull(),
  totalRows: integer('total_rows').notNull().default(0),
  validRows: integer('valid_rows').notNull().default(0),
  invalidRows: integer('invalid_rows').notNull().default(0),
  rowIssues: jsonb('row_issues'),
  status: uploadStatusEnum('status').notNull().default('PROCESSING'),
  uploadedBy: uuid('uploaded_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const campaignRecipients = pgTable('campaign_recipients', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id').references(() => campaigns.id, { onDelete: 'cascade' }).notNull(),
  position: integer('position').notNull(),
  email: text('email').notNull(),
  recipientName: text('recipient_name').notNull(),
  mergeData: jsonb('merge_data').notNull(),
  status: recipientStatusEnum('status').notNull().default('PENDING'),
  resendMessageId: text('resend_message_id'),
  errorCode: text('error_code'),
  attemptCount: integer('attempt_count').notNull().default(0),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  bouncedAt: timestamp('bounced_at', { withTimezone: true }),

  /**
   * Resend's bounce.type ('Permanent', 'Transient', 'Undetermined'), or
   * 'Suppressed' for an email.suppressed event. Only a Permanent bounce
   * auto-suppresses the address, so the UI needs this to explain why a BOUNCED
   * recipient was or was not added to the suppression list.
   */
  bounceType: text('bounce_type'),

  complainedAt: timestamp('complained_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  campaignPositionUnique: uniqueIndex('campaign_recipients_campaign_position_unique').on(t.campaignId, t.position),
  campaignEmailUnique: uniqueIndex('campaign_recipients_campaign_email_unique').on(t.campaignId, t.email),

  // Chunk planning, the "Needs attention" view, and the telemetry counts
  // (delivered/bounced/complained are derived from status, not stored).
  campaignStatusIdx: index('campaign_recipients_campaign_status_idx').on(t.campaignId, t.status),

  /**
   * Webhook fallback lookup when an event carries no recipient tags. Without
   * it every such event scans the whole table. Partial, because every
   * recipient that has not been sent yet has a NULL message ID.
   */
  resendMessageIdUnique: uniqueIndex('campaign_recipients_resend_message_id_unique')
    .on(t.resendMessageId)
    .where(sql`${t.resendMessageId} is not null`),

  emailLowerCheck: check(
    'campaign_recipients_email_lower_check',
    sql`${t.email} = lower(${t.email})`
  ),
}));

/**
 * The unit of work: one QStash message = one chunk of up to 100 recipients =
 * one Resend batch call. This row is the claim/lease, the frozen send set, the
 * recovery record and the durable per-chunk history.
 */
export const dispatchChunks = pgTable('dispatch_chunks', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id').references(() => campaigns.id, { onDelete: 'cascade' }).notNull(),
  chunkIndex: integer('chunk_index').notNull(),

  /** Planned membership, written by the chunk planner in stable file order. */
  recipientIds: uuid('recipient_ids').array().notNull(),

  /**
   * Idempotency layer 4. Recipients frozen at the FIRST lease claim, after the
   * send-time suppression recheck. Every retry re-sends exactly this set, so
   * the payload never drifts; without it a retry could build a different list
   * (someone unsubscribed in between) and Resend would treat it as a new email
   * rather than a duplicate.
   */
  sendSet: uuid('send_set').array(),

  status: chunkStatusEnum('status').notNull().default('PLANNED'),

  /**
   * Incremented on Resume. Part of the QStash deduplication ID
   * (chunk_{id}_e{epoch}), so re-publishing HELD chunks is not swallowed as a
   * duplicate. Without it, Resume publishes IDs QStash has already seen, the
   * messages are dropped, and the campaign silently never finishes.
   */
  epoch: integer('epoch').notNull().default(0),

  attemptCount: integer('attempt_count').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(5),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),

  /** Lease expiry (now() + 120s). Concurrent deliveries cannot double-send. */
  leaseUntil: timestamp('lease_until', { withTimezone: true }),

  /** Needed to cancel still-queued messages on Cancel, and to trace in QStash. */
  qstashMessageId: text('qstash_message_id'),

  /**
   * Idempotency layer 3: ecx/{campaignId}/chunk-{chunkId}, the Resend
   * Idempotency-Key. Stable across every attempt and epoch, and STORED rather
   * than recomputed so it can never be derived differently twice.
   */
  idempotencyKey: text('idempotency_key').notNull().unique(),

  /** Planned size; saves unnesting the array for dashboard counts. */
  recipientCount: integer('recipient_count').notNull(),

  lastError: text('last_error'),

  /** Last Resend HTTP status (429, 5xx, 400/422, 401/403, 409). */
  lastProviderStatus: integer('last_provider_status'),

  /**
   * The most recent 10 attempts: {n, at, outcome, provider_status,
   * returned_status, duration_ms, bisect_depth, error}. QStash logs expire
   * quickly, so this is the durable answer to "what happened to chunk 7?".
   */
  attemptLog: jsonb('attempt_log').notNull().default(sql`'[]'::jsonb`),

  /**
   * Start of the ambiguity window. Resend's idempotency key expires after 24h,
   * so a chunk still unresolved past that must become NEEDS_REVIEW instead of
   * being retried into a possible duplicate send.
   */
  firstAttemptAt: timestamp('first_attempt_at', { withTimezone: true }),

  /** Resend batch response (message IDs), for reconciling a lost DB commit. */
  providerResponse: jsonb('provider_response'),

  /** Set at commit; throughput measurement. */
  sentAt: timestamp('sent_at', { withTimezone: true }),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  // Re-planning can never create duplicate chunks for a campaign.
  campaignChunkUnique: uniqueIndex('dispatch_chunks_campaign_chunk_index_unique').on(t.campaignId, t.chunkIndex),
  // Watchdog scans and dashboard counts.
  campaignStatusIdx: index('dispatch_chunks_campaign_status_idx').on(t.campaignId, t.status),
  // Efficient discovery of leases that expired while a handler was dying.
  expiredLeaseIdx: index('dispatch_chunks_lease_until_idx')
    .on(t.leaseUntil)
    .where(sql`${t.status} = 'SENDING'`),
  // Resend's batch endpoint accepts at most 100 per call.
  recipientCountCheck: check(
    'dispatch_chunks_recipient_ids_len',
    sql`cardinality(${t.recipientIds}) between 1 and 100`
  ),
}));

/**
 * Global do-not-email list, checked at upload time and again at send time.
 *
 * Removal is SOFT. Lifting a suppression re-enables mail to someone who
 * bounced, complained or opted out, so the evidence that they were once
 * suppressed - and who lifted it - has to survive the removal.
 */
export const suppressionList = pgTable('suppression_list', {
  id: uuid('id').primaryKey().defaultRandom(),

  /** Lower-cased and trimmed, so it matches campaign_recipients.email exactly. */
  email: text('email').notNull(),

  reason: suppressionReasonEnum('reason').notNull(),

  /** Provider bounce classification (Resend bounce.subType), for diagnostics. */
  bounceSubtype: text('bounce_subtype'),

  /** The campaign whose send caused an automatic suppression. */
  sourceCampaignId: uuid('source_campaign_id').references(() => campaigns.id, { onDelete: 'set null' }),

  /**
   * The recipient that bounced or complained. Deliberately NOT a foreign key:
   * suppressions are kept permanently, recipient rows are purged with their
   * campaign, and the trace must survive the purge.
   */
  sourceRecipientId: uuid('source_recipient_id'),

  /** The svix-id of the webhook event that created this row. */
  sourceEventId: text('source_event_id'),
  notes: text('notes'),

  /** NULL for rows created automatically by a webhook; set for manual adds. */
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),

  /**
   * Soft removal instead of DELETE. Every upload-time and send-time check must
   * filter `removed_at IS NULL`.
   */
  removedAt: timestamp('removed_at', { withTimezone: true }),

  /** Which ADMIN lifted the suppression. */
  removedBy: uuid('removed_by').references(() => users.id, { onDelete: 'set null' }),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  /**
   * PARTIAL unique index, not a plain UNIQUE(email).
   *
   * With soft removal a removed row keeps occupying the address, so a plain
   * unique constraint means the next hard bounce to that address fails with a
   * unique violation and it can never be suppressed again. Scoping uniqueness
   * to live rows preserves one-row-per-active-address while allowing history.
   *
   * Webhook inserts must name this predicate in their conflict target:
   *   ON CONFLICT (email) WHERE removed_at IS NULL DO NOTHING
   */
  activeEmailUnique: uniqueIndex('suppression_list_email_active_unique')
    .on(t.email)
    .where(sql`${t.removedAt} is null`),

  emailLowerCheck: check(
    'suppression_list_email_lower_check',
    sql`${t.email} = lower(${t.email})`
  ),
}));

/**
 * How the webhook receiver resolved an event. Stored per event so support and
 * the out-of-order tests can see why an event did or did not change state.
 *
 *   APPLIED        a recipient transition or a suppression took effect
 *   IGNORED_STALE  mapped, but the transition was not forward (out-of-order)
 *   IGNORED        a test send, or an event type this service does not act on
 *   UNMAPPED       no campaign recipient matches the event
 *   ERROR          the signed payload did not match the expected envelope
 */
export const webhookProcessResults = ['APPLIED', 'IGNORED_STALE', 'IGNORED', 'UNMAPPED', 'ERROR'] as const;
export type WebhookProcessResult = (typeof webhookProcessResults)[number];

/**
 * Ledger that makes webhook processing idempotent. Resend (via Svix) delivers
 * at least once and out of order; inserting an already-seen event_id is a
 * no-op, so a redelivery can never double-apply a transition.
 *
 * event_id holds the svix-id. campaign_id and recipient_id are deliberately
 * not foreign keys, so a late event is still recorded after its campaign has
 * been purged.
 */
export const webhookEvents = pgTable('webhook_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: text('event_id').notNull().unique(),
  eventType: text('event_type').notNull(),
  provider: text('provider').notNull().default('resend'),
  payload: jsonb('payload').notNull(),

  /** Resend's email_id; fallback mapping to campaign_recipients.resend_message_id. */
  resendMessageId: text('resend_message_id'),

  /** The recipient the event resolved to, if any. */
  campaignId: uuid('campaign_id'),
  recipientId: uuid('recipient_id'),

  /** The provider's own event time (top-level created_at), kept for audit. */
  providerEventAt: timestamp('provider_event_at', { withTimezone: true }),

  processResult: text('process_result').$type<WebhookProcessResult>(),

  processed: boolean('processed').notNull().default(false),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  resendMessageIdx: index('webhook_events_resend_message_id_idx').on(t.resendMessageId),
  campaignReceivedIdx: index('webhook_events_campaign_created_idx').on(t.campaignId, t.createdAt),
  processResultCheck: check(
    'webhook_events_process_result_check',
    sql`${t.processResult} in (${sql.raw(webhookProcessResults.map((v) => `'${v}'`).join(', '))})`
  ),
}));
