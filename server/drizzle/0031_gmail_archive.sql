ALTER TABLE "folders" ADD COLUMN "sync_archived" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "archived" boolean DEFAULT false NOT NULL;