ALTER TABLE "dispatch_chunks" ADD COLUMN "send_set" uuid[];--> statement-breakpoint
ALTER TABLE "dispatch_chunks" ADD COLUMN "epoch" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "dispatch_chunks" ADD COLUMN "qstash_message_id" text;--> statement-breakpoint
ALTER TABLE "dispatch_chunks" ADD COLUMN "idempotency_key" text NOT NULL;--> statement-breakpoint
ALTER TABLE "dispatch_chunks" ADD COLUMN "recipient_count" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "dispatch_chunks" ADD COLUMN "last_provider_status" integer;--> statement-breakpoint
ALTER TABLE "dispatch_chunks" ADD COLUMN "attempt_log" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "dispatch_chunks" ADD COLUMN "first_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dispatch_chunks" ADD COLUMN "provider_response" jsonb;--> statement-breakpoint
ALTER TABLE "dispatch_chunks" ADD COLUMN "sent_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "dispatch_chunks_campaign_seq_unique" ON "dispatch_chunks" USING btree ("campaign_id","chunk_index");--> statement-breakpoint
CREATE INDEX "dispatch_chunks_campaign_status_idx" ON "dispatch_chunks" USING btree ("campaign_id","status");--> statement-breakpoint
CREATE INDEX "dispatch_chunks_lease_until_idx" ON "dispatch_chunks" USING btree ("lease_until") WHERE "dispatch_chunks"."status" = 'SENDING';--> statement-breakpoint
ALTER TABLE "dispatch_chunks" ADD CONSTRAINT "dispatch_chunks_idempotency_key_unique" UNIQUE("idempotency_key");--> statement-breakpoint
ALTER TABLE "dispatch_chunks" ADD CONSTRAINT "dispatch_chunks_recipient_ids_len" CHECK (cardinality("dispatch_chunks"."recipient_ids") between 1 and 100);