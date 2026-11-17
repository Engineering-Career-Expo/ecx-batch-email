import { pgTable, uuid, text, integer, boolean, timestamp, pgEnum } from 'drizzle-orm/pg-core';

export const userRoleEnum = pgEnum('user_role', ['ADMIN', 'CHAIRPERSON', 'TRACK_LEAD']);
export const campaignStatusEnum = pgEnum('campaign_status', ['DRAFT', 'SENDING', 'PAUSED', 'PAUSED_ERROR', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED']);
export const recipientStatusEnum = pgEnum('recipient_status', ['PENDING', 'SENT', 'DELIVERED', 'BOUNCED', 'COMPLAINED', 'SUPPRESSED', 'FAILED', 'CANCELLED']);
export const chunkStatusEnum = pgEnum('chunk_status', ['PLANNED', 'QUEUED', 'SENDING', 'RETRY', 'HELD', 'SENT', 'FAILED', 'CANCELLED', 'NEEDS_REVIEW']);
export const templateStatusEnum = pgEnum('template_status', ['DRAFT', 'PUBLISHED', 'ARCHIVED']);
export const uploadStatusEnum = pgEnum('upload_status', ['PROCESSING', 'COMPLETED', 'FAILED']);
export const suppressionReasonEnum = pgEnum('suppression_reason', ['HARD_BOUNCE', 'COMPLAINT', 'UNSUBSCRIBE', 'MANUAL']);

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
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
});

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
});

import { pgTable, uuid, text, integer, boolean, timestamp, pgEnum, jsonb } from 'drizzle-orm/pg-core';

// ... (keep your enums, users, and tracks tables above here)

export const templates = pgTable('templates', {
  id: uuid('id').primaryKey().defaultRandom(),
  trackId: uuid('track_id').references(() => tracks.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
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
});

export const campaigns = pgTable('campaigns', {
  id: uuid('id').primaryKey().defaultRandom(),
  trackId: uuid('track_id').references(() => tracks.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  templateVersionId: uuid('template_version_id').references(() => templateVersions.id, { onDelete: 'restrict' }).notNull(),
  status: campaignStatusEnum('status').notNull().default('DRAFT'),
  totalRecipients: integer('total_recipients').notNull().default(0),
  sentCount: integer('sent_count').notNull().default(0),
  failedCount: integer('failed_count').notNull().default(0),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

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
  complainedAt: timestamp('complained_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const dispatchChunks = pgTable('dispatch_chunks', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id').references(() => campaigns.id, { onDelete: 'cascade' }).notNull(),
  chunkIndex: integer('chunk_index').notNull(),
  recipientIds: uuid('recipient_ids').array().notNull(),
  status: chunkStatusEnum('status').notNull().default('PLANNED'),
  attemptCount: integer('attempt_count').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(5),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const suppressionList = pgTable('suppression_list', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  reason: suppressionReasonEnum('reason').notNull(),
  sourceEventId: text('source_event_id'),
  notes: text('notes'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const webhookEvents = pgTable('webhook_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: text('event_id').notNull().unique(),
  eventType: text('event_type').notNull(),
  provider: text('provider').notNull().default('resend'),
  payload: jsonb('payload').notNull(),
  processed: boolean('processed').notNull().default(false),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});