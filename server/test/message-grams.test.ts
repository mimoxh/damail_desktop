/** 中日韩短词索引：编码、写入和补建，以及用索引搜索的结果和逐封扫描完全一致 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { eq, inArray, sql } from 'drizzle-orm';
import { cjkGrams, isCaseless, shortTermGrams } from '../src/lib/cjk-grams.js';
import { setup, type Env } from './helpers.js';

describe('编码', () => {
  test('单字和相邻两字，被其他字符隔开的不算相邻', () => {
    assert.equal(cjkGrams('发票').length, 3);
    assert.equal(cjkGrams('发 票').length, 2);
    assert.equal(cjkGrams('发票发票').length, 4);
    assert.equal(cjkGrams('invoice 123').length, 0);
    // 扩展 B 的字不编号，也不能让两边的字连起来
    assert.equal(cjkGrams('发𠮷票').length, 2);
  });

  test('不同的单字、双字编号不同，都放得进 int4', () => {
    const edge = ['\u3400', '\u9fff', '\u3040', '\u30ff', '\uac00', '\ud7a3'];
    const all = new Set([...edge.flatMap((a) => cjkGrams(a)), ...edge.flatMap((a) => edge.map((b) => cjkGrams(a + b).at(-1)!))]);
    // 叠字（如 '㐀㐀'）的最后一项仍是双字
    assert.equal(all.size, 6 + 36);
    for (const g of all) assert.ok(g >= 0 && g <= 2 ** 31 - 1);
  });

  test('只处理一两个字的词；混有其他字符的要再核对', () => {
    assert.equal(shortTermGrams('报销单'), null);
    assert.equal(shortTermGrams('hr'), null);
    assert.equal(shortTermGrams('𠮷'), null);
    assert.deepEqual(shortTermGrams('发票')!.grams.length, 1);
    assert.equal(shortTermGrams('发票')!.exact, true);
    assert.equal(shortTermGrams('5月')!.exact, false);
  });

  test('有大小写的字符不算 caseless', () => {
    for (const t of ['发票', '100%', '2026-01', 'カナ', '한글', '_[]{}']) assert.equal(isCaseless(t), true, t);
    for (const t of ['a', 'Z', '发票A', 'é', 'Ａ', 'İ', 'ß', '\u212a']) assert.equal(isCaseless(t), false, t);
  });
});

describe('搜索', () => {
  let env: Env;
  let mail: typeof import('../src/services/mail.js');
  let grams: typeof import('../src/services/message-grams.js');
  let ingest: typeof import('../src/services/ingest.js');
  const scope = { accountIds: null };
  const TERMS = ['发', '票', '发票', '票发', '合同', '5月', '月5', 'カナ', '한글', '年 ', '𠮷', '不存', 'hr', '报销单', '%发', '发_', '100%'];

  before(async () => {
    env = await setup();
    mail = await import('../src/services/mail.js');
    grams = await import('../src/services/message-grams.js');
    ingest = await import('../src/services/ingest.js');
    const parts = ['发票', '票', '发', '合同', '5月', '5 月', 'カナ', '한글', '年 度', '𠮷', 'HR', 'hr', '报销单', '%发', '发_', '100%', '发 票', 'x'];
    let seed = 7;
    const pick = () => parts[(seed = (seed * 48271) % 2147483647) % parts.length]!;
    await env.db.insert(env.schema.messages).values(
      Array.from({ length: 450 }, (_, i) => {
        const text = [pick(), pick(), pick()].join(i % 3 ? '' : ' ');
        const base = i % 2 ? env.messages.work : env.messages.home;
        return {
          accountId: base.accountId, folderId: base.folderId, uid: 1000 + i, threadId: `g-${i % 2}-${i % 150}`, messageId: `<g${i}@x.test>`,
          subject: text, searchText: text, seen: false, date: new Date(Date.UTC(2026, 0, 1) + i * 60_000),
        };
      }),
    );
    // 摘要里有而正文没有的词，AI 搜索也要召回
    const { rows } = await env.db.execute<{ id: string }>(sql`SELECT id FROM messages WHERE search_text NOT LIKE '%合同%' ORDER BY id LIMIT 3`);
    await env.db.insert(env.schema.messageInsights).values(
      rows.map((r) => ({ messageId: Number(r.id), category: 'work', priority: 'normal', summary: '关于合同', needsReply: false, model: 'm', extracted: { codes: [], amounts: [], dueDate: null, trackingNumbers: [], actionItems: [] } })),
    );
  });
  after(() => env?.close());

  const everything = async () => {
    const out: Record<string, unknown> = {};
    for (const t of TERMS) {
      for (const q of [`"${t}"`, `-"${t}"`, `"${t}" "发"`]) {
        const first = await mail.listThreads({ scope, q, limit: 20 });
        const second = first.nextCursor ? await mail.listThreads({ scope, q, limit: 20, cursor: first.nextCursor }) : null;
        out[q] = [first, second, await mail.listThreads({ scope, q, group: 'message' }), await mail.searchMessages({ scope, q, dedupe: true }), await mail.unreadMessageIds({ scope, q })];
      }
      out[`ai ${t}`] = await mail.searchCandidates(scope, '', [[t, '报销单'], ['合同']], 500);
    }
    return out;
  };

  test('补建前后，各种搜索的结果、顺序和翻页都一样', async () => {
    assert.equal(grams.gramsReady(), false);
    const scanned = await everything();
    await grams.backfillGrams();
    assert.equal(grams.gramsReady(), true);
    assert.deepEqual(await everything(), scanned);
    const direct = await env.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM messages WHERE search_text LIKE '%发票%'`);
    assert.ok(direct.rows[0]!.n > 10);
    assert.equal((await mail.unreadMessageIds({ scope, q: '发票' })).length, direct.rows[0]!.n);
    // 摘要命中的 3 封也在候选里
    const ai = await mail.searchCandidates(scope, '', [['合同']], 500);
    assert.equal(ai.length, (await env.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM messages WHERE search_text LIKE '%合同%'`)).rows[0]!.n + 3);
  });

  const mime = (id: string, body: string) =>
    Buffer.from(`From: a@x.test\r\nSubject: s\r\nMessage-ID: <${id}@x.test>\r\nDate: Thu, 01 Jan 2026 00:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`);
  const search = async (q: string) => mail.unreadMessageIds({ scope, q });

  test('批量、逐封入库和补全正文后马上能搜到，删除后索引一起删掉', async () => {
    const { accountId, folderId } = env.messages.work;
    const input = (uid: number, body: string) => ({ accountId, folderId, uid, source: mime(`n${uid}`, body), flags: [] });
    const [a] = await ingest.ingestBatch([input(5001, '瀚海'), input(5002, '别的')], { onSkip: () => {} });
    const b = await ingest.ingestMessage(input(5003, '瀚海'));
    assert.deepEqual(new Set(await search('瀚海')), new Set([a!.id, b.id]));

    const [row] = await env.db.select().from(env.schema.messages).where(eq(env.schema.messages.id, a!.id));
    await ingest.restoreMessageContent(row!, mime('n5001', '星辰'));
    assert.deepEqual(await search('瀚海'), [b.id]);
    assert.deepEqual(await search('星辰'), [a!.id]);

    await env.db.delete(env.schema.messages).where(inArray(env.schema.messages.id, [a!.id, b.id]));
    const left = await env.db.select().from(env.schema.messageGrams).where(inArray(env.schema.messageGrams.messageId, [a!.id, b.id]));
    assert.equal(left.length, 0);
  });

  test('没有经过入库代码改写的正文，下次补建后按新内容搜索；只改标记不影响索引', async () => {
    const id = env.messages.home.id;
    await env.db.update(env.schema.messages).set({ searchText: '山川' }).where(eq(env.schema.messages.id, id));
    await grams.backfillGrams();
    assert.deepEqual(await search('山川'), [id]);
    await env.db.update(env.schema.messages).set({ searchText: '河流' }).where(eq(env.schema.messages.id, id));
    assert.deepEqual(await search('山川'), []);
    await grams.backfillGrams();
    assert.deepEqual(await search('河流'), [id]);
    await env.db.update(env.schema.messages).set({ flagged: true }).where(eq(env.schema.messages.id, id));
    assert.deepEqual(await search('河流'), [id]);
  });
});
