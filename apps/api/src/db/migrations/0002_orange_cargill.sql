ALTER TABLE "suppression_list" DROP CONSTRAINT "suppression_list_email_unique";--> statement-breakpoint
ALTER TABLE "suppression_list" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "suppression_list" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "suppression_list" ADD COLUMN "removed_by" uuid;--> statement-breakpoint
ALTER TABLE "suppression_list" ADD CONSTRAINT "suppression_list_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suppression_list" ADD CONSTRAINT "suppression_list_removed_by_users_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "suppression_list_email_active_unique" ON "suppression_list" USING btree ("email") WHERE "suppression_list"."removed_at" is null;