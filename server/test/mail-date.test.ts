/** 邮件日期：Date 头用字母时区或认不出时，不能存成同步时间（issue #112） */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { parseDateHeader } from '../src/lib/mail-date.js';
import { setup, type Env } from './helpers.js';

let env: Env;
let ingest: typeof import('../src/services/ingest.js');
before(async () => {
  env = await setup();
  ingest = await import('../src/services/ingest.js');
});
after(() => env?.close());

const RECEIVED = new Date('2017-11-10T18:40:00Z');
let uid = 5000;

async function storedDate(dateHeader: string | null, internalDate?: Date | string) {
  const { accountId, folderId } = env.messages.work;
  const headers = ['From: a@x.test', 'Subject: date', ...(dateHeader === null ? [] : [`Date:${dateHeader}`])];
  const source = Buffer.from([...headers, '', 'body'].join('\r\n'));
  const { id } = await ingest.ingestMessage({ accountId, folderId, uid: ++uid, source, flags: [], internalDate });
  const { db } = await import('../src/db/index.js');
  const { messages } = await import('../src/db/schema.js');
  const [row] = await db.select({ date: messages.date }).from(messages).where(eq(messages.id, id));
  return row!.date.toISOString();
}

test('字母时区按对应的偏移换算', () => {
  const cases: Array<[string, string]> = [
    ['Fri, 10 Nov 2017 19:35:34 CET', '2017-11-10T18:35:34.000Z'],
    ['Mon, 10 Jul 2017 19:35:34 CEST', '2017-07-10T17:35:34.000Z'],
    ['Mon, 10 Jul 2017 19:35:34 BST', '2017-07-10T18:35:34.000Z'],
    ['Fri, 10 Nov 2017 19:35:34 eet', '2017-11-10T17:35:34.000Z'],
    ['Fri Nov 10 19:35:34 CET 2017', '2017-11-10T18:35:34.000Z'],
    ['Fri, 10 Nov 2017 19:35:34 JST', '2017-11-10T10:35:34.000Z'],
    // 数字时区为准
    ['Fri, 10 Nov 2017 19:35:34 +0100 CET', '2017-11-10T18:35:34.000Z'],
    ['Fri, 10 Nov 2017 19:35:34 +0100 (CET)', '2017-11-10T18:35:34.000Z'],
    ['Fri, 10 Nov 2017 19:35:34 -0500', '2017-11-11T00:35:34.000Z'],
    ['Fri, 10 Nov 2017 19:35:34 EST', '2017-11-11T00:35:34.000Z'],
    ['Fri, 10 Nov 2017 19:35:34 GMT', '2017-11-10T19:35:34.000Z'],
  ];
  for (const [value, expected] of cases) assert.equal(parseDateHeader(value)?.toISOString(), expected, value);
});

test('认不出的日期返回 undefined，不猜', () => {
  for (const value of ['', 'garbage', 'Fri, 10 Nov 2017 19:35:34 IST', 'CET']) assert.equal(parseDateHeader(value), undefined, value);
});

test('入库：字母时区的 Date 头优先于收信时间', async () => {
  assert.equal(await storedDate(' Fri, 10 Nov 2017 19:35:34 CET', RECEIVED), '2017-11-10T18:35:34.000Z');
  // 折行的头
  assert.equal(await storedDate('\r\n Fri, 10 Nov 2017\r\n 19:35:34 CET', RECEIVED), '2017-11-10T18:35:34.000Z');
});

test('入库：Date 头认不出、为空或没有时用收信时间', async () => {
  for (const header of [' garbage', ' Fri, 10 Nov 2017 19:35:34 IST', '', null])
    assert.equal(await storedDate(header, RECEIVED), RECEIVED.toISOString(), String(header));
});

test('入库：收信时间也不能用时才记当前时间，并留下日志', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const start = Date.now();
  for (const internalDate of [undefined, 'not a date']) {
    const date = Date.parse(await storedDate(' garbage', internalDate));
    assert.ok(date >= start && date <= Date.now());
  }
  assert.equal(warn.mock.calls.filter((c) => String(c.arguments[0]).includes('没有可用的日期')).length, 2);
});
