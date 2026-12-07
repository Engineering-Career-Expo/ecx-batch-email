ALTER TABLE "campaign_recipients" ADD COLUMN "bounce_type" text;--> statement-breakpoint
ALTER TABLE "suppression_list" ADD COLUMN "bounce_subtype" text;--> statement-breakpoint
ALTER TABLE "suppression_list" ADD COLUMN "source_campaign_id" uuid;--> statement-breakpoint
ALTER TABLE "suppression_list" ADD COLUMN "source_recipient_id" uuid;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD COLUMN "resend_message_id" text;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD COLUMN "campaign_id" uuid;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD COLUMN "recipient_id" uuid;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD COLUMN "provider_event_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD COLUMN "process_result" text;--> statement-breakpoint
ALTER TABLE "suppression_list" ADD CONSTRAINT "suppression_list_source_campaign_id_campaigns_id_fk" FOREIGN KEY ("source_campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "campaign_recipients_campaign_status_idx" ON "campaign_recipients" USING btree ("campaign_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_recipients_resend_message_id_unique" ON "campaign_recipients" USING btree ("resend_message_id") WHERE "campaign_recipients"."resend_message_id" is not null;--> statement-breakpoint
CREATE INDEX "webhook_events_resend_message_id_idx" ON "webhook_events" USING btree ("resend_message_id");--> statement-breakpoint
CREATE INDEX "webhook_events_campaign_created_idx" ON "webhook_events" USING btree ("campaign_id","created_at");--> statement-breakpoint
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_process_result_check" CHECK ("webhook_events"."process_result" in ('APPLIED', 'IGNORED_STALE', 'IGNORED', 'UNMAPPED', 'ERROR'));