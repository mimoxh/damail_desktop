import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { and, eq, inArray, sql } from 'drizzle-orm';
import nodemailer from 'nodemailer';
import { SocksClient } from 'socks';
import type Mail from 'nodemailer/lib/mailer/index.js';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { accounts, drafts, folders, type Account, type Address, type Draft } from '../db/schema.js';
import { describeDbError, errorMessage, loggableError } from '../lib/db-errors.js';
import { cidKey, dropCidImages } from '../lib/quote-images.js';
import { audit } from '../lib/audit.js';
import { accountCredentials, OAuthRefreshError } from './oauth.js';
import { proxyUrlById } from './proxy.js';
import { bus } from '../lib/events.js';
import { syncEngine } from '../sync/engine.js';
import { describeGraphError, graphFetch } from '../sync/graph.js';
import { withImapWriter } from '../sync/imap-writer.js';
import { getProvider } from '../sync/providers.js';
import { setFlags } from './actions.js';
import { changeStatus, composeHtml, composeText, escapeHtml, extractInlineImages, senderOf } from './drafts.js';
import { emitDraftEvent } from './notify.js';
import { createFollowUpForSent } from './followups.js';
import { L } from '../i18n/index.js';
import { allowsPlaintext } from '../lib/transport-security.js';

const TICK_MS = 2000;
const MAX_ATTEMPTS = 3;

type SmtpParams = { host: string; port: number; secure: boolean; username: string; password?: string; accessToken?: string; proxy?: string };

function createTransport(p: SmtpParams) {
  const transport = nodemailer.createTransport({
    host: p.host,
    port: p.port,
    // 465 走隐式 TLS；587/25 必须 STARTTLS 成功才登录，服务器不支持（或被中间人去掉）就直接失败
    secure: p.secure,
    requireTLS: !p.secure && !allowsPlaintext(p.host, p.proxy),
    auth: p.accessToken ? { type: 'OAuth2', user: p.username, accessToken: p.accessToken } : { user: p.username, pass: p.password },
    connectionTimeout: 30_000,
    greetingTimeout: 20_000,
    socketTimeout: 120_000,
    ...(p.proxy ? { proxy: p.proxy } : {}),
  });
  // nodemailer 自带 HTTP 代理，SOCKS 要把模块交给它
  if (p.proxy) transport.set('proxy_socks_module', { SocksClient });
  return transport;
}

type SmtpError = Error & { code?: string; responseCode?: number; response?: string; command?: string; recipient?: string };

export function describeSmtpError(err: unknown): string {
  if (err instanceof OAuthRefreshError) return err.message;
  const dbError = describeDbError(err);
  if (dbError) return dbError;
  const e = err as SmtpError;
  const text = `${e?.response ?? ''} ${e?.message ?? ''}`;
  if (/STARTTLS/i.test(text))
    return L(
      'SMTP 服务器没有提供 STARTTLS 加密，为避免密码明文传输已停止连接：请改用 465 端口（SSL/TLS）或检查网络是否被劫持',
      'The SMTP server did not offer STARTTLS, so the connection was stopped to avoid sending the password in plain text: use port 465 (SSL/TLS) or check the network for interception',
    );
  if (e?.code === 'EAUTH' || /authentication|535|LOGIN/i.test(text))
    return L(
      'SMTP 认证失败：请确认已开启 SMTP 服务，并使用授权码 / 应用专用密码',
      'SMTP authentication failed: make sure SMTP is enabled and use an app password or authorization code',
    );
  if (e?.code === 'EDNS' || /ENOTFOUND/.test(text)) return L('无法解析 SMTP 服务器地址', 'Could not resolve the SMTP server address');
  if (e?.code === 'ETIMEDOUT' || /timeout/i.test(text))
    return L(
      'SMTP 连接超时：服务器无法访问（网络、防火墙或地区限制）',
      'SMTP connection timed out: the server is unreachable (network, firewall or regional restrictions)',
    );
  if (e?.code === 'ECONNECTION' || /ECONNREFUSED/.test(text))
    return L('SMTP 服务器拒绝连接，请检查端口与 SSL 设置', 'The SMTP server refused the connection; check the port and SSL settings');
  if (e?.code === 'EENVELOPE') return L(`收件人被服务器拒绝：${e.response ?? e.message}`, `Recipient rejected by the server: ${e.response ?? e.message}`);
  if (e?.responseCode && e.responseCode >= 500)
    return L(`服务器拒绝发送（${e.responseCode}）：${e.response ?? e.message}`, `The server refused to send (${e.responseCode}): ${e.response ?? e.message}`);
  return e?.response || e?.message || String(err);
}

/** 连接类错误（连不上、断线、超时）。nodemailer 在任何阶段断线都标 CONN，不能单凭它判断邮件有没有开始投递 */
function isConnectionError(err: unknown) {
  const e = err as SmtpError;
  return e?.command === 'CONN' || e?.code === 'EDNS' || (e?.code === 'ECONNECTION' && !e.responseCode);
}

/**
 * 通过 SMTP 投递。started 表示会话（连接、握手、登录）已经就绪、开始提交这封邮件：
 * nodemailer 在发 MAIL FROM 之前才创建正文流，这时调用 transform 的工厂函数，没有这一步正文不可能发出去。
 */
async function submitSmtp(
  params: SmtpParams,
  mail: Mail.Options,
): Promise<{ ok: true; rejected: SmtpError[] } | { ok: false; error: unknown; started: boolean }> {
  let started = false;
  const transport = createTransport(params);
  transport.use('stream', (m, done) => {
    m.message.transform(() => {
      started = true;
      return new PassThrough();
    });
    done();
  });
  try {
    // 只要有一个收件人被接受就算成功，其余被拒的列在 rejectedErrors 里（类型声明里漏了这个字段）
    const info = (await transport.sendMail(mail)) as { rejectedErrors?: SmtpError[] };
    return { ok: true, rejected: info.rejectedErrors ?? [] };
  } catch (error) {
    return { ok: false, error, started };
  } finally {
    transport.close();
  }
}

/** 部分收件人被拒收时给用户的说明。其他人已经收到，整封重发会让他们收到两份 */
function rejectedNote(rejected: SmtpError[]) {
  const reason = (e: SmtpError) => e.response ?? e.message;
  return L(
    `部分收件人被服务器拒绝，没有收到这封邮件：${rejected.map((e) => `${e.recipient}（${reason(e)}）`).join('、')}。其他收件人已发出，重发时请只填被拒的地址`,
    `The server rejected some recipients, who did not get this message: ${rejected.map((e) => `${e.recipient} (${reason(e)})`).join(', ')}. It was sent to everyone else, so resend only to the rejected addresses`,
  );
}

export async function testSmtpConnection(p: SmtpParams) {
  const transport = createTransport(p);
  try {
    await transport.verify();
    return { ok: true as const };
  } catch (err) {
    return { ok: false as const, error: describeSmtpError(err) };
  } finally {
    transport.close();
  }
}

const toMailAddress = (a: Address) => (a.name ? { name: a.name, address: a.address! } : a.address!);

export async function buildMail(d: Draft, account: Account): Promise<Mail.Options> {
  const sender = senderOf(d, account);
  if (sender.invalid) {
    throw new Error(
      L(
        `发件别名 ${d.fromAddress} 已从账户设置中移除，无法发送`,
        `Sending alias ${d.fromAddress} has been removed from account settings and cannot be used`,
      ),
    );
  }
  const domain = sender.address.split('@')[1] ?? 'damail.local';
  const html = composeHtml(d, account.signatureHtml);
  // 引用原文里的图片只在正文用到时带上（取消附上引用后就不用了）
  const attachments = await Promise.all(
    d.attachments
      .filter((a) => !a.cid || html?.includes(`cid:${a.cid}`))
      .map(async (a) => ({
        filename: a.filename,
        contentType: a.contentType,
        content: await readFile(path.join(config.uploadDir, a.path)),
        ...(a.cid ? { cid: a.cid, contentDisposition: 'inline' as const } : {}),
      })),
  );
  const inline = html ? extractInlineImages(html, domain) : { html: undefined, images: [] };
  // SMTP（nodemailer）默认以 from 地址作为 MAIL FROM，服务商已授权的别名可直接通过；
  // Microsoft Graph（/me/sendMail）通过原始 MIME 中的 From 头识别已验证别名（proxyAddresses）。
  return {
    from: sender.name ? { name: sender.name, address: sender.address } : sender.address,
    to: d.to.map(toMailAddress),
    cc: d.cc.map(toMailAddress),
    bcc: d.bcc.map(toMailAddress),
    subject: d.subject,
    text: composeText(d, account.signatureHtml),
    html: inline.html,
    attachments: [...attachments, ...inline.images],
    messageId: `<${randomUUID()}@${domain}>`,
    date: new Date(),
    inReplyTo: d.inReplyTo ?? undefined,
    references: d.references.length ? d.references : undefined,
    headers: { 'X-Mailer': 'DaMail' },
  };
}

// Graph 发信请求体上限 4MB（MIME 经 base64 后计算）
const GRAPH_SEND_LIMIT = 4 * 1024 * 1024;

async function graphBody(mail: Mail.Options) {
  const node = new MailComposer(mail).compile();
  // 密送人只能从 MIME 头里读到
  (node as unknown as { keepBcc: boolean }).keepBcc = true;
  return (await node.build()).toString('base64');
}

/** 引用原文里的图片换成文字，不随邮件带上 */
function withoutQuoteImages(d: Draft): Draft {
  const images = d.attachments.filter((a) => a.cid);
  const labels = new Map(images.map((a) => [cidKey(a.cid!), escapeHtml(L(`[图片：${a.filename}]`, `[Image: ${a.filename}]`))]));
  return { ...d, attachments: d.attachments.filter((a) => !a.cid), quoteHtml: d.quoteHtml && dropCidImages(d.quoteHtml, labels) };
}

/**
 * Graph 账户直接提交原始 MIME，服务器会自动存一份到「已发送邮件」。
 * 回复只因为引用原文里的图片超过上限时去掉图片再发，返回说明；转发是要把内容转给别人，不能悄悄去掉。
 */
async function sendViaGraph(d: Draft, account: Account, mail: Mail.Options): Promise<string | null> {
  let body = await graphBody(mail);
  let note: string | null = null;
  if (body.length > GRAPH_SEND_LIMIT && (d.mode === 'reply' || d.mode === 'replyAll') && d.attachments.some((a) => a.cid)) {
    // 沿用 Message-ID，跟进提醒按它找回信
    body = await graphBody({ ...(await buildMail(withoutQuoteImages(d), account)), messageId: mail.messageId });
    note = L('邮件超过 4MB，引用原文里的图片已换成文字', 'The message exceeded 4 MB, so images in the quoted message were replaced with text');
  }
  if (body.length > GRAPH_SEND_LIMIT)
    throw new Error(
      L(
        '邮件超过 4MB（含附件和引用原文里的图片），微软 Graph 发信暂不支持这么大的邮件',
        'The message exceeds 4 MB (including attachments and images in the quoted message); sending through Microsoft Graph does not support messages this large',
      ),
    );
  await graphFetch(account, '/me/sendMail', { method: 'POST', body, contentType: 'text/plain', timeoutMs: 120_000 });
  return note;
}

/** 存一份到「已发送」。部分服务商会自动保存 SMTP 发出的邮件，先按 Message-ID 查一下避免重复 */
async function saveToSent(account: Account, mail: Mail.Options): Promise<string | null> {
  if (getProvider(account.provider).autoSavesSent) return null;
  const sent = await db.query.folders.findFirst({
    where: and(eq(folders.accountId, account.id), eq(folders.specialUse, '\\Sent')),
  });
  if (!sent) return L('没有找到「已发送」文件夹，未保存副本', 'No Sent folder found; no copy was saved');

  const node = new MailComposer(mail).compile();
  // 已发送副本保留密送人，方便自己查看
  (node as unknown as { keepBcc: boolean }).keepBcc = true;
  const raw = await node.build();

  await new Promise((r) => setTimeout(r, 3000));
  await withImapWriter(account.id, async (client) => {
    const lock = await client.getMailboxLock(sent.path);
    try {
      const found = await client.search({ header: { 'message-id': String(mail.messageId) } }, { uid: true });
      if (found && found.length) return;
    } finally {
      lock.release();
    }
    await client.append(sent.path, raw, ['\\Seen'], mail.date as Date);
  });
  return null;
}

/** 投递一封。只在确定还没开始投递时抛错；开始投递之后的结果都在这里处理完 */
async function deliver(d: Draft) {
  const account = await db.query.accounts.findFirst({ where: eq(accounts.id, d.accountId) });
  if (!account) return finish(d, 'failed', L('账户不存在', 'Account not found'));
  const graph = account.protocol === 'graph';
  if (!graph && !account.smtpHost) return finish(d, 'failed', L('该账户没有配置 SMTP 服务器', 'This account has no SMTP server configured'));

  // 发出后告诉用户的说明
  const notes: string[] = [];
  let mail: Mail.Options;
  try {
    mail = await buildMail(d, account);
  } catch (err) {
    return finish(d, 'failed', L(`生成邮件失败：${(err as Error).message}`, `Failed to build the message: ${(err as Error).message}`));
  }

  if (graph) {
    try {
      const note = await sendViaGraph(d, account, mail);
      if (note) notes.push(note);
    } catch (err) {
      // 提交前要查令牌和代理，提交后不再查库：数据库出错说明还没提交
      if (describeDbError(err)) throw err;
      // 微软可能已收下邮件只是响应超时，不自动重试，避免重复发送（限流已在 graphFetch 里重试）
      const message = describeGraphError(err);
      console.warn(`[send] 草稿 ${d.id} 发送失败：${message}`);
      return finish(d, 'failed', message);
    }
  } else {
    const res = await submitSmtp(
      {
        host: account.smtpHost!,
        port: account.smtpPort ?? 465,
        secure: account.smtpSecure ?? true,
        username: account.username,
        ...(await accountCredentials(account)),
        proxy: await proxyUrlById(account.proxyId),
      },
      mail,
    );
    if (!res.ok) {
      const lost = isConnectionError(res.error);
      // 开始投递后才断线：服务器可能已经收下，重发会让收件人收到两封，交给用户判断
      // 服务器明确回了错误码（如 421）就是没收下，照常显示原因
      const unknown = lost && res.started && !(res.error as SmtpError).responseCode;
      const message =
        unknown
          ? L(
              '发送过程中连接中断，无法确认是否已发出，请先检查「已发送」再决定是否重发',
              'The connection was lost while sending, so it is unknown whether the message went out. Check Sent before resending',
            )
          : describeSmtpError(res.error);
      console.warn(`[send] 草稿 ${d.id} 发送失败（第 ${d.attempts} 次）：${message}`);
      if (lost && !res.started) return retryLater(d, message);
      return finish(d, 'failed', message);
    }
    if (res.rejected.length) {
      console.warn(`[send] 草稿 ${d.id} 有 ${res.rejected.length} 个收件人被服务器拒绝`);
      notes.push(rejectedNote(res.rejected));
    }
  }

  console.log(`[send] 草稿 ${d.id} 已通过 ${d.fromAddress ?? account.email} 发出`);
  // 等「已发送」写进数据库再收尾：收尾也要用数据库，写的说明还会被补写的结果覆盖。失败只记录，不影响「已发送」状态
  // 已有的说明和「已发送」一起写入，不等收尾：收尾要好几秒，中途退出也不能丢
  await settle(d, { status: 'sent', error: notes.join('；') || null, sentMessageId: String(mail.messageId) }, () =>
    afterSent(d, account, mail, notes).catch((err) => console.warn(`[send] 草稿 ${d.id} 发出后的收尾工作出错`, loggableError(err))),
  );
}

async function afterSent(d: Draft, account: Account, mail: Mail.Options, notes: string[]) {
  if (account.protocol !== 'graph') {
    try {
      const note = await saveToSent(account, mail);
      if (note) notes.push(note);
    } catch (err) {
      notes.push(L(`保存到「已发送」失败：${errorMessage(err)}`, `Failed to save to Sent: ${errorMessage(err)}`));
    }
  }
  if (d.sourceMessageId && (d.mode === 'reply' || d.mode === 'replyAll')) {
    try {
      await setFlags({ accountIds: null }, [d.sourceMessageId], { answered: true });
    } catch {
      // 原邮件可能已被移动，忽略
    }
  }
  if (d.followUpDays && mail.messageId) {
    try {
      await createFollowUpForSent({ accountId: d.accountId, messageId: String(mail.messageId), subject: d.subject, to: d.to, days: d.followUpDays });
    } catch (err) {
      notes.push(L(`创建跟进提醒失败：${errorMessage(err)}`, `Failed to create the follow-up reminder: ${errorMessage(err)}`));
    }
  }
  if (notes.length)
    await db
      .update(drafts)
      .set({ error: notes.join('；').replaceAll('\0', '') })
      .where(and(eq(drafts.id, d.id), eq(drafts.status, 'sent')));
  syncEngine.syncNow(account.id);
}

function publish(d: Draft) {
  bus.publish({ type: 'drafts.updated', accountId: d.accountId, draftId: d.id, status: d.status });
}

type Outcome = { status: 'sent' | 'failed' | 'queued'; error: string | null; sentMessageId?: string; sendAt?: Date; attempts?: number };

/**
 * 数据库断开时没写进去的发送结果，恢复后由 tick 补写。
 * 只在内存里：写进去之前进程退出的话，下次启动由 startOutbox 标成「无法确认是否已发出」，不会重发。
 */
const unwritten = new Set<() => Promise<void>>();

/** 写入本进程认领的草稿的结果，写不进去就留着补写，不抛错。then 在结果真正写进去之后执行一次 */
async function settle(d: Draft, result: Outcome, then?: () => Promise<void>) {
  const at = new Date();
  // 错误文字里可能有服务器返回的 NUL，PostgreSQL 存不了，会一直写不进去
  const outcome = { ...result, error: result.error?.replaceAll('\0', '') ?? null };
  const write = async () => {
    const row = await changeStatus(async (tx) => {
      const [updated] = await tx
        .update(drafts)
        .set({ ...outcome, sentAt: outcome.status === 'sent' ? at : null, updatedAt: at })
        // updatedAt 还是认领时写的才算这次认领，之后用户改过或又入队的不能动；等于 at 是上次其实写成功了、只是没收到回应
        .where(and(eq(drafts.id, d.id), inArray(drafts.updatedAt, [d.updatedAt, at])))
        .returning();
      return updated;
    });
    unwritten.delete(write);
    if (!row) return;
    publish(row);
    if (outcome.status === 'queued') return;
    const { status, error } = outcome;
    audit('system', `draft.${status}`, { accountId: d.accountId, target: `draft:${d.id}`, detail: error ? { error } : undefined });
    emitDraftEvent(`draft.${status}`, row);
    await then?.();
  };
  unwritten.add(write);
  await write().catch((err) => console.warn(`[send] 草稿 ${d.id} 的发送结果（${outcome.status}）没写进数据库，稍后补写`, loggableError(err)));
}

const finish = (d: Draft, status: 'failed', error: string) => settle(d, { status, error });

/** 确定还没开始投递的失败：稍后自动重试，次数用完标为失败 */
function retryLater(d: Draft, message: string) {
  if (d.attempts >= MAX_ATTEMPTS) return finish(d, 'failed', message);
  return settle(d, {
    status: 'queued',
    sendAt: new Date(Date.now() + 60_000 * d.attempts),
    error: L(`${message}，稍后自动重试`, `${message}; will retry automatically`),
  });
}

/** 原子地认领到期的邮件，多实例部署时也不会重复发送 */
async function claimDue() {
  let claimed: Draft[] = [];
  try {
    // 放在事务里：提交前就知道认领了哪些，提交时断线才能把它们放回去
    await db.transaction(async (tx) => {
      claimed = await tx
        .update(drafts)
        .set({ status: 'sending', attempts: sql`${drafts.attempts} + 1`, updatedAt: new Date() })
        .where(sql`${drafts.id} IN (SELECT id FROM drafts WHERE status = 'queued' AND send_at <= now() ORDER BY send_at LIMIT 5 FOR UPDATE SKIP LOCKED)`)
        .returning();
    });
    return claimed;
  } catch (err) {
    // 可能其实已经提交，没人处理就会一直停在「发送中」。没提交成的话 updatedAt 对不上，不会改到
    for (const d of claimed) await settle(d, { status: 'queued', error: d.error, attempts: d.attempts - 1 });
    throw err;
  }
}

let timer: NodeJS.Timeout | null = null;
let running = false;

async function tick() {
  if (running) return;
  running = true;
  try {
    for (const write of [...unwritten]) await write().catch(() => {}); // 还连不上，下次再试
    for (const d of await claimDue()) {
      publish(d);
      await deliver(d).catch((err) => {
        const message = describeSmtpError(err);
        console.warn(`[send] 草稿 ${d.id} 没能开始发送：${message}`);
        return describeDbError(err) ? retryLater(d, message) : finish(d, 'failed', message);
      });
    }
  } catch (err) {
    console.warn('[send] 发件队列出错', loggableError(err));
  } finally {
    running = false;
  }
}

export async function startOutbox() {
  // 上次退出时正在发送的邮件无法确认是否已发出，标记为失败交给用户判断，不自动重发
  const stuck = await db.select({ id: drafts.id }).from(drafts).where(eq(drafts.status, 'sending'));
  for (const { id } of stuck)
    await changeStatus(async (tx) => {
      const [failed] = await tx
        .update(drafts)
        .set({
          status: 'failed',
          error: L(
            '服务重启时这封邮件正在发送，无法确认是否已发出，请先检查「已发送」再决定是否重发',
            'The service restarted while this message was sending, so it is unknown whether it went out. Check Sent before resending',
          ),
        })
        .where(and(eq(drafts.id, id), eq(drafts.status, 'sending')))
        .returning();
      return failed;
    });
  if (stuck.length) console.warn(`[send] ${stuck.length} 封邮件发送状态未知，已标记为失败`);
  timer = setInterval(() => void tick(), TICK_MS);
}

export function stopOutbox() {
  if (timer) clearInterval(timer);
  timer = null;
}
