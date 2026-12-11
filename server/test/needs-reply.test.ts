/**
 * 「无需回复」标记（Issue #26）：
 * - REST（/api/v1/messages/batch、/api/v1/threads/batch）与 MCP（set_needs_reply）都能标记和恢复，且幂等；
 * - 跨邮箱副本：单封标记会精准同步到当前权限范围内其他邮箱的同一封邮件副本，不会波及对方会话里的其他邮件；
 * - 后到的跨邮箱副本复用分析结果时会继承源副本的 replyDismissedAt；
 * - 标记后不再出现在 is:needs-reply 搜索、日报待回复、分析统计中，且重新分析（saveInsight）不会覆盖；
 * - 权限（需要 organize / mail:organize）和账户范围隔离严格生效；
 * - 列表返回 hasNeedsReply / hasReplyDismissed（即使需回复的是会话里较早的邮件），会话批量返回精准的 ids 供撤销。
 */
import assert from 'node:assert/strict';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Browser, callTool, obtainTokens, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;
let organizeKey: string;
let readOnlyKey: string;
let workOnlyKey: string;
let jobsMod: typeof import('../src/services/jobs.js');
let uidSeq = 200;

const EMPTY_EXTRACTED = { codes: [], amounts: [], dueDate: null, trackingNumbers: [], actionItems: [] };

const toolText = (r: Awaited<ReturnType<typeof callTool>>) => r.json.result?.content?.[0]?.text ?? '';

async function webJson<T>(path: string, init: { method?: string; body?: unknown } = {}) {
  const res = await web.request(path, {
    method: init.method ?? 'GET',
    headers: { 'x-damail': '1', ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}

async function keyJson<T>(key: string, path: string, init: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`${env.base}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${key}`,
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}

async function insertMsg(opts: {
  account: 'work' | 'home';
  threadId: string;
  messageId: string;
  subject: string;
  fromAddress?: string;
  date?: Date;
  needsReply?: boolean;
}) {
  const { saveInsight } = await import('../src/services/pipeline.js');
  const accountId = env.accounts[opts.account].id;
  const folderId = env.messages[opts.account].folderId;
  const [m] = await env.db
    .insert(env.schema.messages)
    .values({
      accountId,
      folderId,
      uid: uidSeq++,
      threadId: opts.threadId,
      messageId: opts.messageId,
      subject: opts.subject,
      fromAddress: opts.fromAddress ?? 'sender@example.com',
      textBody: `${opts.subject} body`,
      date: opts.date ?? new Date(),
    })
    .returning();
  if (opts.needsReply !== undefined) {
    await saveInsight(m!.id, {
      category: 'work',
      priority: 'normal',
      summary: `summary for ${opts.subject}`,
      needsReply: opts.needsReply,
      extracted: EMPTY_EXTRACTED,
      phishing: null,
      model: 'test-model',
    });
  }
  return m!;
}

before(async () => {
  env = await setup();
  const { generateApiKey, sha256 } = await import('../src/lib/crypto.js');
  const { saveInsight } = await import('../src/services/pipeline.js');
  jobsMod = await import('../src/services/jobs.js');
  await import('../src/services/pipeline.js');

  web = new Browser(env.base);
  const login = await web.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: PASSWORD }),
  });
  assert.equal(login.status, 200);

  const mkKey = async (name: string, scopes: string[], accountIds: number[] | null = null) => {
    const value = generateApiKey();
    await env.db.insert(env.schema.apiKeys).values({
      userId: env.users.alice.id,
      name,
      prefix: value.slice(0, 8),
      keyHash: sha256(value),
      scopes,
      accountIds,
    });
    return value;
  };

  organizeKey = await mkKey('org', ['read', 'organize']);
  readOnlyKey = await mkKey('ro', ['read']);
  workOnlyKey = await mkKey('work-only', ['read', 'organize'], [env.accounts.work.id]);

  // 给 work 和 home 两封默认邮件都写入 needsReply = true 的 AI 分析结果
  for (const m of [env.messages.work, env.messages.home]) {
    await saveInsight(m.id, {
      category: 'work',
      priority: 'normal',
      summary: `summary for ${m.subject}`,
      needsReply: true,
      extracted: EMPTY_EXTRACTED,
      phishing: null,
      model: 'test-model',
    });
  }
});

// 每个测试前重置默认两封邮件的状态，避免用例间相互依赖
beforeEach(async () => {
  const baseIds = [env.messages.work.id, env.messages.home.id];
  await env.db
    .update(env.schema.messageInsights)
    .set({ needsReply: true, replyDismissedAt: null })
    .where(inArray(env.schema.messageInsights.messageId, baseIds));
  await env.db.update(env.schema.messages).set({ answered: false }).where(inArray(env.schema.messages.id, baseIds));
});

after(async () => {
  jobsMod?.stopJobs();
  await env?.close();
});

describe('REST API：消息级与会话级标记无需回复 / 恢复', () => {
  test('POST /api/v1/messages/batch 支持 dismiss_needs_reply / restore_needs_reply 且幂等返回 ids', async () => {
    const id = env.messages.work.id;

    const before = await webJson<{ insight: { needsReply: boolean; replyDismissed: boolean } }>(`/api/v1/messages/${id}`);
    assert.equal(before.status, 200);
    assert.equal(before.body.insight.needsReply, true);
    assert.equal(before.body.insight.replyDismissed, false);

    // 标记为无需回复
    const d1 = await webJson<{ updated: number; ids: number[] }>('/api/v1/messages/batch', {
      method: 'POST',
      body: { ids: [id], action: 'dismiss_needs_reply' },
    });
    assert.equal(d1.status, 200);
    assert.equal(d1.body.updated, 1);
    assert.deepEqual(d1.body.ids, [id]);

    const after = await webJson<{ insight: { needsReply: boolean; replyDismissed: boolean } }>(`/api/v1/messages/${id}`);
    assert.equal(after.body.insight.needsReply, false);
    assert.equal(after.body.insight.replyDismissed, true);

    // 幂等：重复标记返回 updated=0, ids=[]
    const d2 = await webJson<{ updated: number; ids: number[] }>('/api/v1/messages/batch', {
      method: 'POST',
      body: { ids: [id], action: 'dismiss_needs_reply' },
    });
    assert.equal(d2.status, 200);
    assert.equal(d2.body.updated, 0);
    assert.deepEqual(d2.body.ids, []);

    // 恢复为需要回复
    const r1 = await webJson<{ updated: number; ids: number[] }>('/api/v1/messages/batch', {
      method: 'POST',
      body: { ids: [id], action: 'restore_needs_reply' },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.updated, 1);
    assert.deepEqual(r1.body.ids, [id]);

    const restored = await webJson<{ insight: { needsReply: boolean; replyDismissed: boolean } }>(`/api/v1/messages/${id}`);
    assert.equal(restored.body.insight.needsReply, true);
    assert.equal(restored.body.insight.replyDismissed, false);

    // 幂等：重复恢复返回 updated=0
    const r2 = await webJson<{ updated: number; ids: number[] }>('/api/v1/messages/batch', {
      method: 'POST',
      body: { ids: [id], action: 'restore_needs_reply' },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.updated, 0);
    assert.deepEqual(r2.body.ids, []);
  });

  test('无 insight 或 needsReply=false 的邮件标记时幂等返回 0，不存在的 ID 返回 404', async () => {
    const noInsight = await insertMsg({
      account: 'work',
      threadId: 't-no-insight',
      messageId: '<no-insight@local.test>',
      subject: 'no-insight',
    });
    const notNeedsReply = await insertMsg({
      account: 'work',
      threadId: 't-not-needs-reply',
      messageId: '<not-needs-reply@local.test>',
      subject: 'not-needs-reply',
      needsReply: false,
    });

    const res = await webJson<{ updated: number; ids: number[] }>('/api/v1/messages/batch', {
      method: 'POST',
      body: { ids: [noInsight.id, notNeedsReply.id], action: 'dismiss_needs_reply' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.updated, 0);
    assert.deepEqual(res.body.ids, []);

    const missing = await webJson('/api/v1/messages/batch', {
      method: 'POST',
      body: { ids: [999999], action: 'dismiss_needs_reply' },
    });
    assert.equal(missing.status, 404);
  });

  test('POST /api/v1/threads/batch 返回精准 ids，撤销时只恢复本次标记的邮件，不波及此前已忽略的邮件', async () => {
    const threadId = 't-precise-undo';
    const earlier = await insertMsg({
      account: 'work',
      threadId,
      messageId: '<undo-earlier@local.test>',
      subject: 'undo-thread',
      date: new Date(Date.now() - 60_000),
      needsReply: true,
    });
    const later = await insertMsg({
      account: 'work',
      threadId,
      messageId: '<undo-later@local.test>',
      subject: 'undo-thread',
      date: new Date(),
      needsReply: true,
    });

    // 先把较早的那封标为无需回复
    await webJson('/api/v1/messages/batch', { method: 'POST', body: { ids: [earlier.id], action: 'dismiss_needs_reply' } });

    // 再对整个会话执行「标记无需回复」：只有 later 真正被修改
    const d = await webJson<{ updated: number; ids: number[] }>('/api/v1/threads/batch', {
      method: 'POST',
      body: { threadIds: [threadId], action: 'dismiss_needs_reply' },
    });
    assert.equal(d.status, 200);
    assert.equal(d.body.updated, 1);
    assert.deepEqual(d.body.ids, [later.id]);

    // 按返回的精准 ids 撤销：只恢复 later，earlier 保持已忽略
    const r = await webJson<{ updated: number; ids: number[] }>('/api/v1/messages/batch', {
      method: 'POST',
      body: { ids: d.body.ids, action: 'restore_needs_reply' },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.ids, [later.id]);

    const threadAfter = await webJson<{ messages: Array<{ id: number; insight: { needsReply: boolean; replyDismissed: boolean } }> }>(
      `/api/v1/threads/${encodeURIComponent(threadId)}`,
    );
    const earlierRes = threadAfter.body.messages.find((m) => m.id === earlier.id)!;
    const laterRes = threadAfter.body.messages.find((m) => m.id === later.id)!;
    assert.equal(earlierRes.insight.needsReply, false);
    assert.equal(earlierRes.insight.replyDismissed, true);
    assert.equal(laterRes.insight.needsReply, true);
    assert.equal(laterRes.insight.replyDismissed, false);

    // 清理本测试额外插入的邮件，免得影响后续统计断言
    await env.db.delete(env.schema.messages).where(inArray(env.schema.messages.id, [earlier.id, later.id]));
  });

  test('会话列表 hasNeedsReply / hasReplyDismissed 覆盖较早邮件（最新一封不需要回复也能识别）', async () => {
    const threadId = 't-earlier-needs-reply';
    const earlier = await insertMsg({
      account: 'work',
      threadId,
      messageId: '<earlier-nr@local.test>',
      subject: 'earlier-needs-reply',
      date: new Date(Date.now() - 60_000),
      needsReply: true,
    });
    const latest = await insertMsg({
      account: 'work',
      threadId,
      messageId: '<latest-fyi@local.test>',
      subject: 'earlier-needs-reply',
      date: new Date(),
      needsReply: false,
    });

    const list1 = await webJson<{ items: Array<{ threadId: string; hasNeedsReply: boolean; hasReplyDismissed: boolean; insight: { needsReply: boolean } }> }>(
      '/api/v1/threads?view=inbox',
    );
    const th1 = list1.body.items.find((t) => t.threadId === threadId)!;
    assert.ok(th1);
    assert.equal(th1.insight.needsReply, false, '最新一封本身不需要回复');
    assert.equal(th1.hasNeedsReply, true, '会话内存在待回复邮件');
    assert.equal(th1.hasReplyDismissed, false);

    // 标记会话无需回复后，hasNeedsReply 变 false，hasReplyDismissed 变 true
    await webJson('/api/v1/threads/batch', { method: 'POST', body: { threadIds: [threadId], action: 'dismiss_needs_reply' } });
    const list2 = await webJson<{ items: Array<{ threadId: string; hasNeedsReply: boolean; hasReplyDismissed: boolean }> }>('/api/v1/threads?view=inbox');
    const th2 = list2.body.items.find((t) => t.threadId === threadId)!;
    assert.equal(th2.hasNeedsReply, false);
    assert.equal(th2.hasReplyDismissed, true);

    await env.db.delete(env.schema.messages).where(inArray(env.schema.messages.id, [earlier.id, latest.id]));
  });
});

describe('跨邮箱副本同步与继承', () => {
  test('单封标记会同步到其他邮箱的精确同邮件副本，但不波及对方会话里的其他邮件，且遵守账户范围隔离', async () => {
    const sharedMsgId = '<cross-copy-exact@local.test>';
    const workCopy = await insertMsg({
      account: 'work',
      threadId: 't-cross-work',
      messageId: sharedMsgId,
      subject: 'Cross Copy Subject',
      fromAddress: 'Partner@Example.com',
      needsReply: true,
    });
    const homeCopy = await insertMsg({
      account: 'home',
      threadId: 't-cross-home',
      messageId: sharedMsgId,
      subject: 'Cross Copy Subject',
      fromAddress: 'partner@example.com',
      needsReply: true,
    });
    // home 同会话里的另一封不同邮件：绝不能被波及
    const homeSibling = await insertMsg({
      account: 'home',
      threadId: 't-cross-home',
      messageId: '<cross-home-sibling@local.test>',
      subject: 'Re: Cross Copy Subject',
      fromAddress: 'other@example.com',
      needsReply: true,
    });

    // 1. 仅授权 work 账户的 Key 标记 workCopy：不能触碰 homeCopy
    const scopedRes = await keyJson<{ updated: number; ids: number[] }>(workOnlyKey, '/api/v1/messages/batch', {
      method: 'POST',
      body: { ids: [workCopy.id], action: 'dismiss_needs_reply' },
    });
    assert.equal(scopedRes.status, 200);
    assert.deepEqual(scopedRes.body.ids, [workCopy.id]);

    const homeAfterScoped = await webJson<{ insight: { needsReply: boolean; replyDismissed: boolean } }>(`/api/v1/messages/${homeCopy.id}`);
    assert.equal(homeAfterScoped.body.insight.needsReply, true, '受限 Key 不能修改未授权账户里的副本');
    assert.equal(homeAfterScoped.body.insight.replyDismissed, false);

    // 先恢复 workCopy，再测试全权限网页会话
    await webJson('/api/v1/messages/batch', { method: 'POST', body: { ids: [workCopy.id], action: 'restore_needs_reply' } });

    // 2. 全权限标记 workCopy：同步更新 workCopy 和 homeCopy，绝不动 homeSibling
    const fullRes = await webJson<{ updated: number; ids: number[] }>('/api/v1/messages/batch', {
      method: 'POST',
      body: { ids: [workCopy.id], action: 'dismiss_needs_reply' },
    });
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.body.updated, 2);
    assert.deepEqual([...fullRes.body.ids].sort((a, b) => a - b), [workCopy.id, homeCopy.id].sort((a, b) => a - b));

    const homeCopyAfter = await webJson<{ insight: { needsReply: boolean; replyDismissed: boolean } }>(`/api/v1/messages/${homeCopy.id}`);
    assert.equal(homeCopyAfter.body.insight.needsReply, false);
    assert.equal(homeCopyAfter.body.insight.replyDismissed, true);

    const siblingAfter = await webJson<{ insight: { needsReply: boolean; replyDismissed: boolean } }>(`/api/v1/messages/${homeSibling.id}`);
    assert.equal(siblingAfter.body.insight.needsReply, true, '副本所在会话的其他邮件必须保持原状');
    assert.equal(siblingAfter.body.insight.replyDismissed, false);

    // 审计日志应记录实际更新（含跨邮箱扩展副本）的精确 ids
    const expectedIds = [workCopy.id, homeCopy.id].sort((a, b) => a - b);
    let auditIds: number[] | null = null;
    for (let i = 0; i < 40; i++) {
      const [row] = await env.db
        .select()
        .from(env.schema.auditLogs)
        .where(and(eq(env.schema.auditLogs.action, 'messages.dismiss_needs_reply'), eq(env.schema.auditLogs.actor, `user:${env.users.alice.id}`)))
        .orderBy(desc(env.schema.auditLogs.id))
        .limit(1);
      const ids = (row?.detail as { ids?: number[] } | null)?.ids;
      if (ids && ids.length === 2 && ids.includes(workCopy.id) && ids.includes(homeCopy.id)) {
        auditIds = [...ids].sort((a, b) => a - b);
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.deepEqual(auditIds, expectedIds, '审计日志 detail.ids 应记录实际扩展更新的副本 ID');

    await env.db.delete(env.schema.messages).where(inArray(env.schema.messages.id, [workCopy.id, homeCopy.id, homeSibling.id]));
  });

  test('后到的跨邮箱副本复用已有分析结果时，继承源副本的 replyDismissedAt', async () => {
    const aiMod = await import('../src/services/ai.js');
    const prevSetting = await env.db.query.settings.findFirst({ where: eq(env.schema.settings.key, 'ai') });
    const msgId = '<late-copy-dismissed@local.test>';
    const firstCopy = await insertMsg({
      account: 'work',
      threadId: 't-late-work',
      messageId: msgId,
      subject: 'Late Arrival Copy',
      fromAddress: 'client@example.com',
      needsReply: true,
    });
    let lateCopyId: number | null = null;
    try {
      // 启用 AI（仅用于触发 copiedInsight 路径，不会发起任何真实模型请求）
      await aiMod.saveAiSettings({
        enabled: true,
        analysisEnabled: true,
        channels: [
          {
            id: 'ch-copy',
            name: 'copy-test',
            provider: 'openai',
            baseUrl: 'http://127.0.0.1:1/v1',
            apiKey: 'test-key',
            models: ['test-model'],
            modelsSyncedAt: null,
            prices: {},
            priceRate: 1,
            concurrency: null,
          },
        ],
        channelId: 'ch-copy',
        model: 'test-model',
        effort: 'low',
        assistantChannelId: null,
        assistantModel: null,
        assistantEffort: null,
        translateChannelId: null,
        translateModel: null,
        translateLanguage: '',
        accountIds: null,
      });

      // 用户先将第一份副本标为无需回复
      await webJson('/api/v1/messages/batch', { method: 'POST', body: { ids: [firstCopy.id], action: 'dismiss_needs_reply' } });

      // 之后另一邮箱收到同一封邮件的副本（尚无 insight）
      const lateCopy = await insertMsg({
        account: 'home',
        threadId: 't-late-home',
        messageId: msgId,
        subject: 'Late Arrival Copy',
        fromAddress: 'client@example.com',
      });
      lateCopyId = lateCopy.id;

      jobsMod.startJobs();
      await jobsMod.enqueue('process_message', { messageId: lateCopy.id, analyzeOnly: true });
      // 等待 process_message 任务完成
      const deadline = Date.now() + 10_000;
      let doneResult: Record<string, unknown> | null = null;
      while (Date.now() < deadline) {
        const rows = await env.db
          .select()
          .from(env.schema.jobs)
          .where(and(eq(env.schema.jobs.type, 'process_message'), eq(env.schema.jobs.status, 'done')));
        const hit = rows.find((j) => Number(j.payload.messageId) === lateCopy.id);
        if (hit) {
          doneResult = hit.result as Record<string, unknown>;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }

      assert.ok(doneResult, '后到副本的 process_message 应已完成');
      assert.equal(doneResult.copiedFrom, firstCopy.id);

      const lateDetail = await webJson<{ insight: { needsReply: boolean; replyDismissed: boolean } }>(`/api/v1/messages/${lateCopy.id}`);
      assert.equal(lateDetail.body.insight.needsReply, false, '后到副本应继承无需回复状态');
      assert.equal(lateDetail.body.insight.replyDismissed, true);
    } finally {
      jobsMod.stopJobs();
      if (prevSetting) {
        await env.db.update(env.schema.settings).set({ value: prevSetting.value }).where(eq(env.schema.settings.key, 'ai'));
      } else {
        await env.db.delete(env.schema.settings).where(eq(env.schema.settings.key, 'ai'));
      }
      await env.db
        .delete(env.schema.messages)
        .where(inArray(env.schema.messages.id, lateCopyId ? [firstCopy.id, lateCopyId] : [firstCopy.id]));
    }
  });
});

describe('搜索、日报、统计、规则与重新分析语义', () => {
  test('is:needs-reply 搜索、日报与统计都排除已标记无需回复的邮件，恢复后重新出现', async () => {
    const { collectReportData, startOfDay, addDays } = await import('../src/services/reports.js');
    const { getAnalytics } = await import('../src/services/analytics.js');
    const { ruleMatches } = await import('../src/services/rules.js');

    const workId = env.messages.work.id;
    const homeId = env.messages.home.id;
    const today = startOfDay(new Date());
    const tomorrow = addDays(today, 1);
    const yesterday = addDays(today, -1);

    // 初始：work 和 home 都在 is:needs-reply、日报和统计中
    const sBefore = await webJson<{ items: Array<{ id: number }> }>('/api/v1/messages?q=is:needs-reply');
    assert.ok(sBefore.body.items.some((m) => m.id === workId));
    assert.ok(sBefore.body.items.some((m) => m.id === homeId));

    const tBefore = await webJson<{ items: Array<{ threadId: string }> }>('/api/v1/threads?view=inbox&q=is:needs-reply%20-is:answered');
    assert.ok(tBefore.body.items.some((t) => t.threadId === env.messages.work.threadId));

    const repBefore = await collectReportData(today, tomorrow, yesterday);
    assert.ok(repBefore.needsReply.some((i) => i.id === workId));

    const anaBefore = await getAnalytics(7);
    assert.equal(anaBefore.totals.needsReply, 2);

    // 标记 work 为无需回复
    await webJson('/api/v1/messages/batch', { method: 'POST', body: { ids: [workId], action: 'dismiss_needs_reply' } });

    // is:needs-reply 排除 work，保留 home；-is:needs-reply 包含 work
    const sAfter = await webJson<{ items: Array<{ id: number }> }>('/api/v1/messages?q=is:needs-reply');
    assert.ok(!sAfter.body.items.some((m) => m.id === workId));
    assert.ok(sAfter.body.items.some((m) => m.id === homeId));

    const sNeg = await webJson<{ items: Array<{ id: number }> }>('/api/v1/messages?q=-is:needs-reply');
    assert.ok(sNeg.body.items.some((m) => m.id === workId));

    const tAfter = await webJson<{ items: Array<{ threadId: string }> }>('/api/v1/threads?view=inbox&q=is:needs-reply%20-is:answered');
    assert.ok(!tAfter.body.items.some((t) => t.threadId === env.messages.work.threadId));
    assert.ok(tAfter.body.items.some((t) => t.threadId === env.messages.home.threadId));

    // 日报排除 work
    const repAfter = await collectReportData(today, tomorrow, yesterday);
    assert.ok(!repAfter.needsReply.some((i) => i.id === workId));
    assert.ok(repAfter.needsReply.some((i) => i.id === homeId));

    // 统计排除 work（同时验证已回复的邮件被标为无需回复时，replied 也一并排除）
    const anaAfter = await getAnalytics(7);
    assert.equal(anaAfter.totals.needsReply, 1);
    assert.equal(anaAfter.totals.replied, 0);

    await env.db.update(env.schema.messages).set({ answered: true }).where(eq(env.schema.messages.id, workId));
    const anaDismissedAnswered = await getAnalytics(7);
    assert.equal(anaDismissedAnswered.totals.needsReply, 1);
    assert.equal(anaDismissedAnswered.totals.replied, 0);

    // 规则条件 needs_reply=true 对已标记无需回复的邮件不命中
    const row = await env.db.query.messageInsights.findFirst({ where: eq(env.schema.messageInsights.messageId, workId) });
    assert.ok(row?.replyDismissedAt);
    assert.equal(
      ruleMatches(
        { accountIds: null, match: 'all', conditions: [{ field: 'needs_reply', op: 'is', value: true }] },
        { message: env.messages.work, insight: row! },
      ),
      false,
    );

    // 恢复后全部重新出现
    await env.db.update(env.schema.messages).set({ answered: false }).where(eq(env.schema.messages.id, workId));
    await webJson('/api/v1/messages/batch', { method: 'POST', body: { ids: [workId], action: 'restore_needs_reply' } });
    const sRestored = await webJson<{ items: Array<{ id: number }> }>('/api/v1/messages?q=is:needs-reply');
    assert.ok(sRestored.body.items.some((m) => m.id === workId));
    const repRestored = await collectReportData(today, tomorrow, yesterday);
    assert.ok(repRestored.needsReply.some((i) => i.id === workId));
    const anaRestored = await getAnalytics(7);
    assert.equal(anaRestored.totals.needsReply, 2);
  });

  test('重新分析（saveInsight）保留 replyDismissedAt，不会重新打开已忽略的邮件', async () => {
    const { saveInsight } = await import('../src/services/pipeline.js');
    const id = env.messages.work.id;

    await webJson('/api/v1/messages/batch', { method: 'POST', body: { ids: [id], action: 'dismiss_needs_reply' } });

    // 模拟 AI 重新分析，仍然判定 needsReply = true
    const saved = await saveInsight(id, {
      category: 'important',
      priority: 'high',
      summary: 'updated summary after reanalyze',
      needsReply: true,
      extracted: EMPTY_EXTRACTED,
      phishing: null,
      model: 'test-model-v2',
    });
    assert.equal(saved.summary, 'updated summary after reanalyze');
    assert.equal(saved.needsReply, true, '底层 AI 字段仍保留 true');
    assert.ok(saved.replyDismissedAt, '用户的无需回复标记必须保留');

    // 对外展示和搜索仍为「无需回复」
    const detail = await webJson<{ insight: { summary: string; needsReply: boolean; replyDismissed: boolean } }>(`/api/v1/messages/${id}`);
    assert.equal(detail.body.insight.summary, 'updated summary after reanalyze');
    assert.equal(detail.body.insight.needsReply, false);
    assert.equal(detail.body.insight.replyDismissed, true);

    const search = await webJson<{ items: Array<{ id: number }> }>('/api/v1/messages?q=is:needs-reply');
    assert.ok(!search.body.items.some((m) => m.id === id));
  });
});

describe('权限、账户范围隔离与 MCP 工具', () => {
  test('只读 API Key 被 REST 拒绝（403），带 organize 权限的 Key 可正常操作', async () => {
    const id = env.messages.work.id;

    const deniedMsg = await keyJson(readOnlyKey, '/api/v1/messages/batch', {
      method: 'POST',
      body: { ids: [id], action: 'dismiss_needs_reply' },
    });
    assert.equal(deniedMsg.status, 403);

    const deniedThread = await keyJson(readOnlyKey, '/api/v1/threads/batch', {
      method: 'POST',
      body: { threadIds: [env.messages.work.threadId], action: 'dismiss_needs_reply' },
    });
    assert.equal(deniedThread.status, 403);

    const ok = await keyJson<{ updated: number; ids: number[] }>(organizeKey, '/api/v1/messages/batch', {
      method: 'POST',
      body: { ids: [id], action: 'dismiss_needs_reply' },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.updated, 1);
    assert.deepEqual(ok.body.ids, [id]);

    const restore = await keyJson<{ updated: number; ids: number[] }>(organizeKey, '/api/v1/messages/batch', {
      method: 'POST',
      body: { ids: [id], action: 'restore_needs_reply' },
    });
    assert.equal(restore.status, 200);
    assert.equal(restore.body.updated, 1);
    assert.deepEqual(restore.body.ids, [id]);
  });

  test('账户范围隔离：仅授权 work 账户的 Key 不能操作 home 账户的邮件', async () => {
    const denied = await keyJson(workOnlyKey, '/api/v1/messages/batch', {
      method: 'POST',
      body: { ids: [env.messages.home.id], action: 'dismiss_needs_reply' },
    });
    assert.equal(denied.status, 403);

    const mcpDenied = await callTool(env, workOnlyKey, 'set_needs_reply', { ids: [env.messages.home.id], needs_reply: false });
    assert.equal(mcpDenied.json.result?.isError, true);

    const mcpOk = await callTool(env, workOnlyKey, 'set_needs_reply', { ids: [env.messages.work.id], needs_reply: false });
    assert.equal(mcpOk.json.result?.isError, undefined, toolText(mcpOk));
    assert.equal(JSON.parse(toolText(mcpOk)).updated, 1);

    const mcpRestore = await callTool(env, workOnlyKey, 'set_needs_reply', { ids: [env.messages.work.id], needs_reply: true });
    assert.equal(mcpRestore.json.result?.isError, undefined, toolText(mcpRestore));
    assert.equal(JSON.parse(toolText(mcpRestore)).updated, 1);
  });

  test('MCP OAuth：mail:read 令牌返回 403 insufficient_scope，mail:organize 令牌可标记与恢复', async () => {
    const readTok = await obtainTokens(env, { scope: 'mail:read' });
    const denied = await callTool(env, readTok.access_token!, 'set_needs_reply', { ids: [env.messages.work.id], needs_reply: false });
    assert.equal(denied.status, 403);
    assert.match(denied.headers.get('www-authenticate') ?? '', /scope="mail:organize"/);

    const orgTok = await obtainTokens(env, { scope: 'mail:read mail:organize' });
    const dismiss = await callTool(env, orgTok.access_token!, 'set_needs_reply', { ids: [env.messages.work.id], needs_reply: false });
    assert.equal(dismiss.status, 200);
    assert.equal(dismiss.json.result?.isError, undefined, toolText(dismiss));
    const dismissOut = JSON.parse(toolText(dismiss)) as { updated: number; ids: number[] };
    assert.equal(dismissOut.updated, 1);
    assert.deepEqual(dismissOut.ids, [env.messages.work.id]);

    // 通过 MCP get_email 验证字段
    const fetched = await callTool(env, orgTok.access_token!, 'get_email', { id: env.messages.work.id });
    const email = JSON.parse(toolText(fetched)) as { insight: { needsReply: boolean; replyDismissed: boolean } };
    assert.equal(email.insight.needsReply, false);
    assert.equal(email.insight.replyDismissed, true);

    // 恢复
    const restore = await callTool(env, orgTok.access_token!, 'set_needs_reply', { ids: [env.messages.work.id], needs_reply: true });
    assert.equal(restore.status, 200);
    assert.equal(JSON.parse(toolText(restore)).updated, 1);
  });
});
