/**
 * 日报 / 周报：
 * - 删除的报告不会被定时任务重新生成和推送，手动生成和之后的周期照常；
 * - 判定为危险的邮件不列进重要、待回复和账单，也不算进看板的待回复和标签推荐。
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { setup, type Env } from './helpers.js';

let env: Env;
let reports: typeof import('../src/services/reports.js');

before(async () => {
  env = await setup();
  reports = await import('../src/services/reports.js');
});

after(async () => {
  await env?.close();
});

describe('删除报告', () => {
  const schedule = (daily: boolean, weekly: boolean, hour = 0) =>
    reports.saveReportSettings({ daily: { enabled: daily, hour }, weekly: { enabled: weekly, hour }, aiSummary: false });
  const list = async (kind: 'daily' | 'weekly') => (await reports.listReports(kind)).map((r) => r.periodStart.getTime());
  const now = new Date();
  const yesterday = reportsStart(-1);

  function reportsStart(offset: number) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + offset);
    return d;
  }

  beforeEach(async () => {
    await env.db.delete(env.schema.reports);
    await env.db.delete(env.schema.settings);
  });

  for (const kind of ['daily', 'weekly'] as const)
    test(`${kind}：删掉后不再自动生成，可以手动生成，再删也不会回来`, async () => {
      await schedule(kind === 'daily', kind === 'weekly');
      await reports.checkSchedule(now);
      const [first] = await reports.listReports(kind);
      assert.ok(first, '到点自动生成');
      await reports.deleteReport(first.id);
      await reports.checkSchedule(now);
      assert.deepEqual(await list(kind), []);

      const manual = await reports.generateReport(kind);
      assert.equal(manual.periodStart.getTime(), first.periodStart.getTime());
      await reports.checkSchedule(now);
      assert.equal((await list(kind)).length, 1);
      await reports.deleteReport(manual.id);
      await reports.checkSchedule(now);
      assert.deepEqual(await list(kind), []);
    });

  test('只影响这一种报告的这一期：另一种和下一期照常生成', async () => {
    await schedule(true, true);
    await reports.checkSchedule(now);
    const [daily] = await reports.listReports('daily');
    await reports.deleteReport(daily!.id);
    await reports.checkSchedule(now);
    assert.equal((await list('weekly')).length, 1);
    await reports.checkSchedule(reports.addDays(now, 1));
    assert.deepEqual(await list('daily'), [reportsStart(0).getTime()]);
  });

  test('之后又删了更早的报告，最近一期仍然不会回来', async () => {
    await schedule(true, false);
    const old = await reports.generateReport('daily', reports.addDays(yesterday, -3));
    await reports.checkSchedule(now);
    const latest = (await reports.listReports('daily'))[0]!;
    await reports.deleteReport(latest.id);
    await reports.deleteReport(old.id);
    await reports.checkSchedule(now);
    assert.deepEqual(await list('daily'), []);
  });

  test('没开定时时删掉的完整报告，打开定时后也不补', async () => {
    await schedule(false, false);
    const r = await reports.generateReport('daily');
    await reports.deleteReport(r.id);
    await schedule(true, false);
    await reports.checkSchedule(now);
    assert.deepEqual(await list('daily'), []);
  });

  test('当天只有一部分数据的报告删掉后，第二天照常出完整的', async () => {
    await schedule(true, false);
    const partial = await reports.generateReport('daily', now);
    await reports.deleteReport(partial.id);
    await reports.checkSchedule(reports.addDays(now, 1));
    assert.deepEqual(await list('daily'), [reportsStart(0).getTime()]);
  });
});

describe('危险邮件', () => {
  test('不进重要、待回复、账单、看板待回复和标签推荐', async () => {
    const { db, schema } = env;
    const start = reports.startOfDay(new Date());
    const end = reports.addDays(start, 1);
    let uid = 500;
    const add = async (subject: string, verdict: 'dangerous' | 'suspicious' | null, from: string) => {
      const [m] = await db
        .insert(schema.messages)
        .values({
          accountId: env.accounts.work.id,
          folderId: env.messages.work.folderId,
          uid: uid++,
          threadId: `t-${subject}`,
          messageId: `<${subject}@example.com>`,
          subject,
          fromAddress: from,
          date: new Date(),
        })
        .returning();
      await db.insert(schema.messageInsights).values({
        messageId: m!.id,
        category: 'finance',
        priority: 'high',
        summary: subject,
        needsReply: true,
        extracted: { codes: [], amounts: [{ value: 100, currency: 'CNY' }], dueDate: '2026-12-31', trackingNumbers: [], actionItems: [] },
        model: 'test',
      });
      if (verdict) await db.insert(schema.messageSecurity).values({ messageId: m!.id, verdict, score: 50, signals: [], version: 'test' });
    };
    for (let i = 0; i < 20; i++) await add(`phish-${i}`, 'dangerous', 'billing@evil.example');
    await add('normal', null, 'pat@example.com');
    await add('unsure', 'suspicious', 'sam@example.com');

    const data = await reports.collectReportData(start, end, reports.addDays(start, -1));
    const expected = ['normal', 'unsure'];
    assert.deepEqual(data.important.map((i) => i.subject).sort(), expected);
    assert.deepEqual(data.needsReply.map((i) => i.subject).sort(), expected);
    assert.deepEqual(data.bills.map((i) => i.subject).sort(), expected);
    assert.equal(data.byCategory.find((c) => c.category === 'finance')?.count, 22, '分类数量仍然包含全部来信');

    const { getAnalytics } = await import('../src/services/analytics.js');
    assert.equal((await getAnalytics(7)).totals.needsReply, 2);

    const { buildSuggestGroups } = await import('../src/services/labels.js');
    assert.deepEqual((await buildSuggestGroups()).filter((g) => g.key.includes('evil.example')), []);
  });
});
