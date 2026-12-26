import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ContactIndex, contactIndex, type ContactEntry } from '../src/lib/contact-index.js';
import { cached, noteStatement } from '../src/lib/data-cache.js';

// 固定种子，失败能复现
let seed = 1;
const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
const word = (max: number) => Array.from({ length: 1 + random(max) }, () => 'abC.@张 '[random(7)]).join('');

describe('联系人联想', () => {
  test('和逐个字段匹配一致：按排名取前几个，不跨字段匹配', () => {
    for (let round = 0; round < 30; round++) {
      const entries: ContactEntry[] = Array.from({ length: 1 + random(80) }, (_, i) => ({
        address: word(12), names: Array.from({ length: random(3) }, () => word(12)), alias: random(4) ? null : word(6), n: 100 - i,
      }));
      const index = new ContactIndex(entries);
      for (let i = 0; i < 100; i++) {
        const q = word(4);
        const has = (s: string) => s.toLowerCase().includes(q.toLowerCase());
        const expected = entries.filter((e) => [e.address, ...e.names, e.alias ?? ''].some(has)).slice(0, 5);
        assert.deepEqual(index.search(q, 5), expected.map((e) => ({ name: e.names.find(has) ?? e.names[0], address: e.address, ...(e.alias ? { alias: e.alias } : {}) })), `query ${JSON.stringify(q)}`);
      }
    }
  });

  test('旧名字、备注名都能匹配', () => {
    const index = new ContactIndex([
      { address: 'alice@example.test', names: ['Alice', 'Ally Former'], alias: null, n: 9 },
      { address: 'bob@example.test', names: [], alias: '老王', n: 3 },
    ]);
    assert.deepEqual(index.search('EXAMPLE.TEST', 10).map((r) => r.address), ['alice@example.test', 'bob@example.test']);
    assert.equal(index.search('former', 10)[0]!.name, 'Ally Former');
    assert.deepEqual(index.search('老王', 10), [{ name: undefined, address: 'bob@example.test', alias: '老王' }]);
    assert.deepEqual(index.search('nobody', 10), []);
  });

  test('各范围合计超过上限时，先丢最久没用的；单独一份再大也保留', async () => {
    const loads: string[] = [];
    const get = async (key: string, size: number) => {
      const entry: ContactEntry = { address: 'a@x.test', names: [], alias: null, n: 1 };
      await contactIndex(key, async () => { loads.push(key); return new Array<ContactEntry>(size).fill(entry); });
      await new Promise((r) => setImmediate(r));
    };
    await get('*', 60_000);
    await get('1', 30_000);
    await get('*', 60_000);
    await get('2', 30_000);
    assert.deepEqual(loads, ['*', '1', '2']);
    await get('*', 60_000);
    await get('1', 30_000);
    assert.deepEqual(loads, ['*', '1', '2', '1'], '丢掉的是最久没用的 1，不是最早加载的 *');
    await get('big', 150_000);
    await get('big', 150_000);
    assert.deepEqual(loads.slice(4), ['big']);
    await get('*', 60_000);
    assert.deepEqual(loads.slice(5), ['*']);
  });
});

describe('读缓存', () => {
  test('相同版本只算一次，相关表写入和事务提交后失效', async () => {
    let calls = 0;
    const get = () => cached('k', 60_000, async () => ++calls);
    assert.deepEqual(await Promise.all([get(), get()]), [1, 1]);
    const client = {};
    noteStatement(client, 'select * from messages for update');
    noteStatement(client, 'insert into "audit_logs" values ($1)');
    assert.equal(await get(), 1);
    noteStatement(client, 'update "messages" set "seen" = $1');
    assert.equal(await get(), 2);
    // 提交前算出的结果，提交后作废
    noteStatement(client, 'commit');
    assert.equal(await get(), 3);
    noteStatement(client, 'commit');
    assert.equal(await get(), 3);
  });

  test('失败的结果不缓存', async () => {
    await assert.rejects(cached('bad', 60_000, () => Promise.reject(new Error('x'))));
    assert.equal(await cached('bad', 60_000, async () => 1), 1);
  });
});
