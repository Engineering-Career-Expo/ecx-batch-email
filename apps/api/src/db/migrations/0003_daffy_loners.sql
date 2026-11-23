-- Hand-edited after generation to backfill position safely on non-empty tables.
ALTER TABLE "campaign_recipients" ADD COLUMN "position" integer;--> statement-breakpoint
WITH ranked AS (
  SELECT "id", row_number() OVER (PARTITION BY "campaign_id" ORDER BY "created_at" ASC, "id" ASC) - 1 AS rn
  FROM "campaign_recipients"
)
UPDATE "campaign_recipients" cr
SET "position" = ranked.rn
FROM ranked
WHERE cr."id" = ranked."id" AND cr."position" IS NULL;--> statement-breakpoint
ALTER TABLE "campaign_recipients" ALTER COLUMN "position" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_recipients_campaign_email_unique" ON "campaign_recipients" USING btree ("campaign_id","email");