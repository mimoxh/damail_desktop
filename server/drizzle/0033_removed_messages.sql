CREATE TABLE "removed_messages" (
	"folder_id" integer NOT NULL,
	"uid" bigint NOT NULL,
	"local_id" bigint NOT NULL,
	"message_id" text,
	"thread_id" text NOT NULL,
	"data" jsonb NOT NULL,
	"removed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "removed_messages_folder_id_uid_pk" PRIMARY KEY("folder_id","uid")
);
--> statement-breakpoint
ALTER TABLE "removed_messages" ADD CONSTRAINT "removed_messages_folder_id_folders_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."folders"("id") ON DELETE cascade ON UPDATE no action;