import { pgTable, uuid, text, integer, timestamp, jsonb, pgEnum } from 'drizzle-orm/pg-core';

export const campaignStatusEnum = pgEnum('campaign_status', ['DRAFT', 'QUEUED', 'PROCESSING', 'COMPLETED', 'PAUSED', 'CANCELLED']);
export const recipientStatusEnum = pgEnum('recipient_status', ['PENDING', 'SENT', 'DELIVERED', 'BOUNCED', 'FAILED']);

export const campaigns = pgTable('campaigns', {
  id: uuid('id').defaultRandom().primaryKey(),
  title: text('title').notNull(),
  subject: text('subject').notNull(),
  senderIdentity: text('sender_identity').notNull(),
  status: campaignStatusEnum('status').default('DRAFT').notNull(),
  totalRecipients: integer('total_recipients').default(0).notNull(),
  sentCount: integer('sent_count').default(0).notNull(),
  deliveredCount: integer('delivered_count').default(0).notNull(),
  bouncedCount: integer('bounced_count').default(0).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const templates = pgTable('templates', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  subject: text('subject').notNull(),
  htmlContent: text('html_content').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const campaignRecipients = pgTable('campaign_recipients', {
  id: uuid('id').defaultRandom().primaryKey(),
  campaignId: uuid('campaign_id').references(() => campaigns.id, { onDelete: 'cascade' }).notNull(),
  email: text('email').notNull(),
  name: text('name'),
  metadata: jsonb('metadata'),
  status: recipientStatusEnum('status').default('PENDING').notNull(),
  resendMessageId: text('resend_message_id'),
  errorDetails: text('error_details'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const suppressionList = pgTable('suppression_list', {
  id: uuid('id').defaultRandom().primaryKey(),
  email: text('email').unique().notNull(),
  reason: text('reason').notNull(), // 'bounce' | 'complaint' | 'unsubscribe'
  createdAt: timestamp('created_at').defaultNow().notNull(),
});