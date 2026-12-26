CREATE TABLE "thread_aliases" (
	"account_id" integer NOT NULL,
	"old_id" text NOT NULL,
	"thread_id" text NOT NULL,
	CONSTRAINT "thread_aliases_old_id_account_id_pk" PRIMARY KEY("old_id","account_id")
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "mail_layout" text DEFAULT 'thread' NOT NULL;--> statement-breakpoint
ALTER TABLE "thread_aliases" ADD CONSTRAINT "thread_aliases_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "thread_aliases_target" ON "thread_aliases" USING btree ("account_id","thread_id");
--> statement-breakpoint
-- 同一邮箱内，共同引用的原信可能从未收到。只用完整邮件标识串联，不重排 Gmail 原生会话。
-- 每个标识只向最小会话 ID 连边，避免长会话生成两两组合。一个会话可能连接多组引用。
WITH RECURSIVE identifiers AS (
  SELECT DISTINCT m.account_id, m.thread_id, ref
  FROM messages m
  CROSS JOIN LATERAL unnest(m."references" || ARRAY[m.in_reply_to, m.message_id]) AS ids(ref)
  WHERE m.thread_id NOT LIKE 'gm:%' AND ref ~ '^<[^<>@[:space:]]+@[^<>@[:space:]]+>$'
), grouped AS (
  SELECT account_id, thread_id, min(thread_id) OVER (PARTITION BY account_id, ref) AS hub FROM identifiers
), links AS (
  SELECT DISTINCT account_id, thread_id, hub FROM grouped WHERE thread_id <> hub
), edges AS (
  SELECT account_id, thread_id AS src, hub AS dst FROM links
  UNION ALL
  SELECT account_id, hub, thread_id FROM links
), roots AS (
  SELECT account_id, hub FROM links EXCEPT SELECT account_id, thread_id FROM links
), connected(account_id, thread_id, root) AS (
  SELECT account_id, hub, hub FROM roots
  UNION
  SELECT e.account_id, e.dst, c.root FROM connected c JOIN edges e ON e.account_id = c.account_id AND e.src = c.thread_id
)
INSERT INTO thread_aliases (account_id, old_id, thread_id)
SELECT account_id, thread_id, min(root) FROM connected
GROUP BY account_id, thread_id HAVING thread_id <> min(root);
--> statement-breakpoint
UPDATE drafts d SET thread_id = a.thread_id
FROM thread_aliases a
WHERE a.old_id = d.thread_id AND (
  a.account_id = d.account_id OR EXISTS (
    SELECT 1 FROM messages m WHERE m.id = d.source_message_id AND m.account_id = a.account_id AND m.thread_id = a.old_id
  )
);
--> statement-breakpoint
UPDATE messages m SET thread_id = a.thread_id
FROM thread_aliases a WHERE a.account_id = m.account_id AND a.old_id = m.thread_id;
