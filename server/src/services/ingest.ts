import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { convert as htmlToText } from 'html-to-text';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { messages, threadAliases, type Address, type AttachmentMeta, type Message, type RemovedMessage } from '../db/schema.js';
import { sha256 } from '../lib/crypto.js';
import { isMessageDataError } from '../lib/db-errors.js';
import { withBodyUnsubscribe } from '../lib/body-unsubscribe.js';
import { parseListHeaders } from '../lib/list-headers.js';
import { mailDate } from '../lib/mail-date.js';
import { stripNul } from '../lib/strip-nul.js';
import { ActionError } from './actions.js';
import { enqueueMany, wakeJobs } from './jobs.js';
import { saveGrams } from './message-grams.js';
import { markRawInUse } from './raw-gc.js';
import { restoreRemoved } from './removed-messages.js';
import { buildSearchText } from './search-text.js';
import { L } from '../i18n/index.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type IncomingMessage = {
  accountId: number;
  folderId: number;
  uid: number;
  /** Graph 账户的邮件 ID */
  remoteId?: string;
  source: Buffer;
  flags: Set<string> | string[];
  internalDate?: Date | string;
  size?: number;
  truncated?: boolean;
  gmThreadId?: string;
  /** 服务器曾经漏报、现在重新出现的邮件：沿用原来的 ID 和会话，恢复标签和分析结果 */
  removed?: RemovedMessage;
};

const parseOptions = { skipTextToHtml: true, skipImageLinks: true, keepCidLinks: true } as const;

export async function parseRaw(source: Buffer): Promise<ParsedMail> {
  return simpleParser(source, parseOptions);
}

export async function readRaw(rawPath: string): Promise<Buffer> {
  return readFile(path.join(config.rawDir, rawPath));
}

async function storeRaw(accountId: number, source: Buffer): Promise<string> {
  const hash = sha256(source);
  const rel = path.join(String(accountId), hash.slice(0, 2), `${hash}.eml`);
  const abs = path.join(config.rawDir, rel);
  // 告诉清理任务这个文件正在使用：入库事务提交前数据库里还查不到引用
  markRawInUse(rel);
  if (existsSync(abs)) {
    // 复用已有文件时刷新修改时间，清理任务按修改时间留宽限期
    const now = new Date();
    try {
      await utimes(abs, now, now);
      return rel;
    } catch {
      // 刚好被删掉了，下面重新写入
    }
  }
  await mkdir(path.dirname(abs), { recursive: true });
  // 先写临时文件再改名：中途出错或进程退出不会留下内容不全的 .eml 被之后当成已存在而复用
  const tmp = `${abs}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, source);
    await rename(tmp, abs);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return rel;
}

function flattenAddresses(input: AddressObject | AddressObject[] | undefined): Address[] {
  if (!input) return [];
  const out: Address[] = [];
  for (const obj of Array.isArray(input) ? input : [input]) {
    for (const v of obj.value) {
      if (v.group) for (const g of v.group) out.push({ name: g.name || undefined, address: g.address });
      else out.push({ name: v.name || undefined, address: v.address });
    }
  }
  return out;
}

function normalizeRefs(value: string | string[] | undefined): string[] {
  if (!value) return [];
  const list = Array.isArray(value) ? value : value.split(/\s+/);
  return [...new Set(list.map((s) => s.trim()).filter(Boolean))];
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function messageBody(parsed: ParsedMail | null) {
  const html = parsed?.html || null;
  let text = parsed?.text ?? null;
  if (!text && html) text = htmlToText(html, { wordwrap: false, selectors: [{ selector: 'img', format: 'skip' }] });
  const attachments: AttachmentMeta[] = (parsed?.attachments ?? []).map((a, index) => {
    const cid = a.contentId ? a.contentId.replace(/^<|>$/g, '') : null;
    return {
      index,
      filename: a.filename ?? null,
      contentType: a.contentType,
      size: a.size,
      cid,
      inline: Boolean(cid && (a.contentDisposition === 'inline' || a.related)),
    };
  });
  return { html, text, attachments };
}

/** 按需补齐预览，只更新正文和附件；保留邮件 ID、会话、标记和已有分析。 */
export async function restoreMessageContent(message: Message, source: Buffer): Promise<Message> {
  const parsed = await parseRaw(source);
  // 入库时 Message-ID 去掉了 NUL，比较时要按同样的规则处理
  if (message.messageId && stripNul(parsed.messageId ?? null) !== message.messageId)
    throw new ActionError(L('原始邮件标识已变化，请重新同步', 'The original Message-ID changed; sync the mailbox again'), 409);
  const { html, text, attachments } = messageBody(parsed);
  const rawPath = await storeRaw(message.accountId, source);
  const searchText = buildSearchText({ ...message, attachments, textBody: text });
  const values = stripNul({
    textBody: text,
    htmlBody: html,
    snippet: collapse(text ?? '').slice(0, 200),
    attachments,
    hasAttachments: attachments.some((a) => !a.inline),
    searchText,
    rawPath,
    size: source.length,
    truncated: false,
    listInfo: withBodyUnsubscribe(parseListHeaders(source), { subject: message.subject, inReplyTo: message.inReplyTo, htmlBody: html, textBody: text }),
  });
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(messages)
      .set(values)
      .where(and(eq(messages.id, message.id), eq(messages.folderId, message.folderId), eq(messages.uid, message.uid)))
      .returning();
    if (row) await saveGrams(tx, [row]);
    return row;
  });
  if (!updated) throw new ActionError(L('邮件已移动或删除，请刷新后重试', 'The message was moved or deleted; refresh and retry'), 404);
  return updated;
}

/** 只有完整的邮件标识才用来按「共同引用」归并，忽略占位符 */
const isSharedRef = (ref: string) => /^<[^<>@\s]+@[^<>@\s]+>$/.test(ref);

/** 同一邮箱的多个文件夹可能并发入库。先等前一封提交，再检查是否已经有共同引用。 */
const lockThreads = (tx: Tx, accountId: number) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('damail:thread'), ${accountId}::int)`);

/** 把 others 这些会话并入 chosen */
async function mergeThreads(tx: Tx, accountId: number, chosen: string, others: string[]) {
  await tx
    .update(threadAliases)
    .set({ threadId: chosen })
    .where(and(eq(threadAliases.accountId, accountId), inArray(threadAliases.threadId, others)));
  await tx.insert(threadAliases).values(others.map((oldId) => ({ accountId, oldId, threadId: chosen })));
  // 回复草稿可以改用其他邮箱发件，仍须跟随原邮件的会话。
  await tx.execute(sql`
    UPDATE drafts d SET thread_id = ${chosen}
    WHERE d.thread_id = ANY(${sql.param(others)}::text[]) AND (
      d.account_id = ${accountId} OR EXISTS (
        SELECT 1 FROM messages m WHERE m.id = d.source_message_id AND m.account_id = ${accountId} AND m.thread_id = d.thread_id
      )
    )
  `);
  await tx
    .update(messages)
    .set({ threadId: chosen })
    .where(and(eq(messages.accountId, accountId), inArray(messages.threadId, others)));
}

/**
 * 重新出现的邮件原来的会话现在是哪个：不在的这段时间里，那个会话可能已经并入别的会话。
 * 不能直接用旧 ID：旧链接会指到别处，之后再归并时 thread_aliases 也会主键冲突
 */
async function previousThreads(tx: Tx, accountId: number, batch: Prepared[]) {
  const ids = batch.flatMap((p) => (p.removed ? [p.removed.threadId] : []));
  const rows = ids.length
    ? await tx
        .select({ oldId: threadAliases.oldId, threadId: threadAliases.threadId })
        .from(threadAliases)
        .where(and(eq(threadAliases.accountId, accountId), inArray(threadAliases.oldId, ids)))
    : [];
  const current = new Map(rows.map((r) => [r.oldId, r.threadId]));
  return (id: string) => current.get(id) ?? id;
}

/**
 * 归并会话：Gmail 直接用服务器给的 X-GM-THRID；
 * 其他服务商按 Message-ID / In-Reply-To / References 关联，必要时合并已有会话。
 */
async function resolveThreadId(tx: Tx, p: Prepared, newThreadId: () => string): Promise<string> {
  const { accountId, gmThreadId } = p.input;
  const { messageId, refs, removed } = p;
  if (gmThreadId) return `gm:${accountId}:${gmThreadId}`;
  const conds = [];
  if (refs.length) {
    conds.push(sql`${messages.messageId} = ANY(${sql.param(refs)}::text[])`);
    // 同一事项的通知可能都只引用一个未投递或未同步的根邮件。仅匹配完整标识，忽略占位符。
    const shared = refs.filter(isSharedRef);
    if (shared.length) conds.push(sql`${messages.references} && ${sql.param(shared)}::text[]`);
  }
  if (messageId) {
    conds.push(sql`${messages.references} @> ARRAY[${messageId}]::text[]`);
    conds.push(sql`${messages.messageId} = ${messageId}`);
  }
  if (!conds.length && !removed) return newThreadId();

  await lockThreads(tx, accountId);
  const rows = conds.length
    ? await tx
        .selectDistinct({ threadId: messages.threadId })
        .from(messages)
        .where(and(eq(messages.accountId, accountId), sql`${messages.threadId} NOT LIKE 'gm:%'`, sql`(${sql.join(conds, sql` OR `)})`))
    : [];
  // 没有关联邮件时，重新出现的邮件沿用原来的会话，旧链接仍然有效
  if (!rows.length) return removed ? (await previousThreads(tx, accountId, [p]))(removed.threadId) : newThreadId();

  const [chosen, ...others] = rows.map((r) => r.threadId).sort();
  if (others.length) await mergeThreads(tx, accountId, chosen!, others);
  return chosen!;
}

/**
 * resolveThreadId 的整批版本：一次取出所有可能相关的行，在内存里按入库顺序用并查集归并，
 * 结果和逐封入库一致（每封只能看到已有邮件和排在它前面的邮件）
 */
async function resolveThreadIds(tx: Tx, batch: Prepared[], newThreadId: () => string) {
  const { accountId } = batch[0]!.input;
  const threaded = batch.filter((p) => !p.input.gmThreadId && (p.refs.length || p.messageId || p.removed));
  /** 被并掉的会话 → 并入的会话 */
  const parent = new Map<string, string>();
  const find = (id: string) => {
    let root = id;
    while (parent.has(root)) root = parent.get(root)!;
    return root;
  };
  const byMessageId = new Map<string, Set<string>>();
  const byRef = new Map<string, Set<string>>();
  const put = (map: Map<string, Set<string>>, key: string, threadId: string) => {
    const set = map.get(key);
    if (set) set.add(threadId);
    else map.set(key, new Set([threadId]));
  };
  const index = (threadId: string, messageId: string | null, refs: string[]) => {
    if (messageId) put(byMessageId, messageId, threadId);
    for (const ref of refs) put(byRef, ref, threadId);
  };

  let previous = (id: string) => id;
  if (threaded.length) {
    await lockThreads(tx, accountId);
    previous = await previousThreads(tx, accountId, threaded);
    const own = threaded.flatMap((p) => (p.messageId ? [p.messageId] : []));
    const ids = [...new Set([...own, ...threaded.flatMap((p) => p.refs)])];
    const refKeys = [...new Set([...own, ...threaded.flatMap((p) => p.refs.filter(isSharedRef))])];
    const known = await tx
      .select({ threadId: messages.threadId, messageId: messages.messageId, references: messages.references })
      .from(messages)
      .where(
        and(
          eq(messages.accountId, accountId),
          sql`${messages.threadId} NOT LIKE 'gm:%'`,
          sql`(${messages.messageId} = ANY(${sql.param(ids)}::text[]) OR ${messages.references} && ${sql.param(refKeys)}::text[])`,
        ),
      );
    for (const r of known) index(r.threadId, r.messageId, r.references);
  }

  const merges: Array<{ chosen: string; others: string[] }> = [];
  const threadIds = batch.map(({ input, messageId, refs, removed }) => {
    if (input.gmThreadId) return `gm:${accountId}:${input.gmThreadId}`;
    const matched = new Set<string>();
    const take = (set: Set<string> | undefined) => {
      for (const id of set ?? []) matched.add(find(id));
    };
    for (const ref of refs) {
      take(byMessageId.get(ref));
      if (isSharedRef(ref)) take(byRef.get(ref));
    }
    if (messageId) {
      take(byRef.get(messageId));
      take(byMessageId.get(messageId));
    }
    const [first, ...others] = [...matched].sort();
    const chosen = first ?? (removed ? find(previous(removed.threadId)) : newThreadId());
    if (others.length) {
      merges.push({ chosen, others });
      for (const id of others) parent.set(id, chosen);
    }
    index(chosen, messageId, refs);
    return chosen;
  });
  return { threadIds, merges, find };
}

/** 事务之外的准备工作：保存原始邮件、解析、拼出除会话 ID 外的整行数据 */
async function prepare(input: IncomingMessage) {
  const flags = [...input.flags];
  const rawPath = await storeRaw(input.accountId, input.source);

  let parsed: ParsedMail | null = null;
  try {
    parsed = await parseRaw(input.source);
  } catch (err) {
    console.warn(`[ingest] 解析失败 account=${input.accountId} uid=${input.uid}:`, (err as Error).message);
  }

  const { html, text, attachments } = messageBody(parsed);

  const from = flattenAddresses(parsed?.from)[0];
  const to = flattenAddresses(parsed?.to);
  const cc = flattenAddresses(parsed?.cc);
  const replyTo = flattenAddresses(parsed?.replyTo);
  const subject = parsed?.subject ?? (parsed ? '' : '(无法解析的邮件)');
  // 这几个字段在归并会话时就会作为查询参数，先去掉 NUL；其余字段在入库前统一处理
  const messageId = stripNul(parsed?.messageId ?? null);
  const inReplyTo = stripNul(parsed?.inReplyTo ?? null);
  const refs = stripNul(normalizeRefs(parsed?.references));
  if (inReplyTo && !refs.includes(inReplyTo)) refs.push(inReplyTo);

  let date = mailDate(parsed, input.internalDate);
  if (!date) {
    console.warn(`[ingest] 邮件没有可用的日期，先记为当前时间 account=${input.accountId} uid=${input.uid}`);
    date = new Date();
  }
  const snippet = collapse(text ?? '').slice(0, 200);
  const searchText = buildSearchText({ subject, fromName: from?.name ?? null, fromAddress: from?.address ?? null, to, cc, attachments, textBody: text });

  const values = stripNul({
    accountId: input.accountId,
    folderId: input.folderId,
    uid: input.uid,
    remoteId: input.remoteId ?? null,
    messageId,
    inReplyTo,
    references: refs,
    subject,
    fromName: from?.name ?? null,
    fromAddress: from?.address?.toLowerCase() ?? null,
    to,
    cc,
    replyTo,
    date,
    snippet,
    textBody: text,
    htmlBody: html,
    attachments,
    hasAttachments: attachments.some((a) => !a.inline),
    flags,
    seen: flags.includes('\\Seen'),
    flagged: flags.includes('\\Flagged'),
    answered: flags.includes('\\Answered'),
    size: input.size ?? input.source.length,
    truncated: input.truncated ?? false,
    rawPath,
    listInfo: withBodyUnsubscribe(parseListHeaders(input.source), { subject, inReplyTo, htmlBody: html, textBody: text }),
    searchText,
  });
  // Message-ID 对不上就不是同一封，按普通邮件入库
  const removed = input.removed?.messageId === messageId ? input.removed : undefined;
  return { input, messageId, refs, date, values, removed };
}

type Prepared = Awaited<ReturnType<typeof prepare>>;

function ingested(p: Prepared, threadId: string, row: { id: number; inserted: boolean }) {
  const { seen, fromName, fromAddress, subject } = p.values;
  return {
    ...row,
    date: p.date,
    seen,
    threadId,
    sender: fromName?.trim() || fromAddress || '',
    subject,
    /** 之前移除过、现在重新出现的：早就处理过，不再提醒和执行规则 */
    reappeared: Boolean(p.input.removed),
  };
}

/** 入库用的整行。重新出现的邮件沿用原来的 ID，其余由数据库生成 */
const rowOf = (p: Prepared, threadId: string) => ({ ...p.values, threadId: stripNul(threadId), ...(p.removed ? { id: p.removed.localId } : {}) });

async function insertOne(tx: Tx, p: Prepared, newThreadId: () => string) {
  const threadId = await resolveThreadId(tx, p, newThreadId);
  const { values } = p;
  const [row] = await tx
    .insert(messages)
    .overridingSystemValue()
    .values(rowOf(p, threadId))
    .onConflictDoUpdate({
      target: [messages.folderId, messages.uid],
      set: { flags: values.flags, seen: values.seen, flagged: values.flagged, answered: values.answered },
    })
    // xmax = 0 说明这一行是新插入的，而不是冲突后更新的
    .returning({ id: messages.id, inserted: sql<boolean>`(xmax = 0)` });
  if (row!.inserted) await saveGrams(tx, [{ id: row!.id, searchText: values.searchText }]);
  if (p.removed && row!.inserted) await restoreRemoved(tx, p.removed);
  return ingested(p, threadId, row!);
}

/** 返回本地邮件 ID；inserted 为 false 表示已存在（只更新了标记） */
export async function ingestMessage(input: IncomingMessage, newThreadId: () => string = randomUUID) {
  const p = await prepare(input);
  return db.transaction((tx) => insertOne(tx, p, newThreadId));
}

export type Ingested = ReturnType<typeof ingested>;

type BatchOptions = {
  /** 返回 true 的新邮件在同一事务里排进 process_message 队列：邮件入了库就一定有任务。重新出现的不排 */
  enqueueIf?: (date: Date) => boolean;
  /** 邮件数据本身有问题、被跳过时调用 */
  onSkip: (input: IncomingMessage, err: unknown) => void;
  newThreadId?: () => string;
};

/** 整批写不了、需要逐封处理（批内重复，或库里已经有这个 UID） */
class NeedsPerRow extends Error {}

async function enqueueArrivals(tx: Tx, rows: Ingested[], { enqueueIf }: BatchOptions) {
  const due = enqueueIf ? rows.filter((r) => r.inserted && !r.reappeared && enqueueIf(r.date)) : [];
  await enqueueMany(tx, 'process_message', due.map((r) => ({ messageId: r.id })));
}

async function insertMany(tx: Tx, batch: Prepared[], opts: BatchOptions): Promise<Ingested[]> {
  const key = (r: { folderId: number; uid: number }) => `${r.folderId}:${r.uid}`;
  const keys = new Set(batch.map((p) => key(p.input)));
  if (keys.size < batch.length || batch.some((p) => p.input.accountId !== batch[0]!.input.accountId)) throw new NeedsPerRow();

  // 已经存在的邮件只更新标记，归并会话的依据是它库里的内容而不是这次下载的：有这种邮件就整批逐封处理
  const pairs = sql`SELECT * FROM unnest(${sql.param(batch.map((p) => p.input.folderId))}::int[], ${sql.param(batch.map((p) => p.input.uid))}::bigint[])`;
  const [existing] = await tx.select({ id: messages.id }).from(messages).where(sql`(${messages.folderId}, ${messages.uid}) IN (${pairs})`).limit(1);
  if (existing) throw new NeedsPerRow();

  const { threadIds, merges, find } = await resolveThreadIds(tx, batch, opts.newThreadId ?? randomUUID);
  for (const m of merges) await mergeThreads(tx, batch[0]!.input.accountId, m.chosen, m.others);
  const inserted = await tx
    .insert(messages)
    .overridingSystemValue()
    .values(batch.map((p, i) => rowOf(p, find(threadIds[i]!))))
    .onConflictDoNothing({ target: [messages.folderId, messages.uid] })
    .returning({ id: messages.id, folderId: messages.folderId, uid: messages.uid });
  // 查重之后又有别处写入了同一个 UID
  if (inserted.length < batch.length) throw new NeedsPerRow();
  for (const p of batch) if (p.removed) await restoreRemoved(tx, p.removed);
  const ids = new Map(inserted.map((r) => [key(r), r.id]));
  await saveGrams(tx, batch.map((p) => ({ id: ids.get(key(p.input))!, searchText: p.values.searchText })));
  const rows = batch.map((p, i) => ingested(p, threadIds[i]!, { id: ids.get(key(p.input))!, inserted: true }));
  await enqueueArrivals(tx, rows, opts);
  return rows;
}

async function writeBatch(batch: Prepared[], opts: BatchOptions): Promise<Array<Ingested | null>> {
  if (!batch.length) return [];
  try {
    return await db.transaction((tx) => insertMany(tx, batch, opts));
  } catch (err) {
    if (!(err instanceof NeedsPerRow) && !isMessageDataError(err)) throw err;
  }
  const out: Array<Ingested | null> = [];
  for (const p of batch) {
    try {
      out.push(
        await db.transaction(async (tx) => {
          const row = await insertOne(tx, p, opts.newThreadId ?? randomUUID);
          await enqueueArrivals(tx, [row], opts);
          return row;
        }),
      );
    } catch (err) {
      if (!isMessageDataError(err)) throw err;
      opts.onSkip(p.input, err);
      out.push(null);
    }
  }
  return out;
}

/**
 * 按顺序入库一批同一邮箱的邮件，结果和输入一一对应，被跳过的是 null。
 * 正常情况一个事务写完；其中有邮件数据问题时退回逐封入库，只跳过出问题的那封
 */
export async function ingestBatch(inputs: IncomingMessage[], opts: BatchOptions): Promise<Array<Ingested | null>> {
  const settled = await Promise.allSettled(inputs.map(prepare));
  const failedAt = settled.findIndex((r) => r.status === 'rejected');
  const ready = settled.slice(0, failedAt < 0 ? settled.length : failedAt).map((r) => (r as PromiseFulfilledResult<Prepared>).value);
  const rows = await writeBatch(ready, opts);
  if (opts.enqueueIf) wakeJobs();
  // 保存文件失败等错误：排在它前面的照常入库，再抛出中断本次同步
  if (failedAt >= 0) throw (settled[failedAt] as PromiseRejectedResult).reason;
  return rows;
}
