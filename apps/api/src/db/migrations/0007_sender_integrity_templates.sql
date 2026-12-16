ALTER TABLE "users" DROP CONSTRAINT "users_email_unique";--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "from_name" text;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "from_email" text;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "reply_to_email" text;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "last_error" text;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN "slug" text;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN "description" text;--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_recipients_campaign_position_unique" ON "campaign_recipients" USING btree ("campaign_id","position");--> statement-breakpoint
CREATE INDEX "campaigns_active_status_idx" ON "campaigns" USING btree ("status") WHERE "campaigns"."status" in ('SENDING', 'PAUSED', 'PAUSED_ERROR');--> statement-breakpoint
CREATE INDEX "campaigns_created_by_created_at_idx" ON "campaigns" USING btree ("created_by","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "template_versions_template_version_unique" ON "template_versions" USING btree ("template_id","version_number");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_lower_unique" ON "users" USING btree (lower("email"));--> statement-breakpoint
ALTER TABLE "templates" ADD CONSTRAINT "templates_slug_unique" UNIQUE("slug");--> statement-breakpoint
ALTER TABLE "campaign_recipients" ADD CONSTRAINT "campaign_recipients_email_lower_check" CHECK ("campaign_recipients"."email" = lower("campaign_recipients"."email"));--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_from_email_lower_check" CHECK ("campaigns"."from_email" is null or "campaigns"."from_email" = lower("campaigns"."from_email"));--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_reply_to_email_lower_check" CHECK ("campaigns"."reply_to_email" is null or "campaigns"."reply_to_email" = lower("campaigns"."reply_to_email"));--> statement-breakpoint
ALTER TABLE "suppression_list" ADD CONSTRAINT "suppression_list_email_lower_check" CHECK ("suppression_list"."email" = lower("suppression_list"."email"));--> statement-breakpoint
ALTER TABLE "tracks" ADD CONSTRAINT "tracks_brand_primary_color_hex_check" CHECK ("tracks"."brand_primary_color" ~ '^#[0-9A-Fa-f]{6}$');
