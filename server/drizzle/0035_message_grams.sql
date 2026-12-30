CREATE TABLE "message_grams" (
	"message_id" bigint PRIMARY KEY NOT NULL,
	"grams" integer[] NOT NULL
);
--> statement-breakpoint
ALTER TABLE "message_grams" ADD CONSTRAINT "message_grams_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "message_grams_grams" ON "message_grams" USING gin ("grams");--> statement-breakpoint
-- 正文被改写时旧索引作废。放在数据库里：回滚到旧版本期间改过的邮件，再升级后也会重新补建
CREATE FUNCTION message_grams_reset() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM message_grams WHERE message_id = NEW.id;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER message_grams_reset AFTER UPDATE OF search_text ON messages
FOR EACH ROW WHEN (OLD.search_text IS DISTINCT FROM NEW.search_text) EXECUTE FUNCTION message_grams_reset();
