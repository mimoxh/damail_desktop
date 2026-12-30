/**
 * AI 搜索：模型给出的过滤条件只保留认得的语法，排除条件（带引号的也一样）不能丢。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSearchQuery } from '../src/lib/search-query.js';
import { sanitizeFilters } from '../src/services/semantic.js';

test('带引号的排除条件连同引号一起保留，解析后仍是排除', () => {
  const raw = '-from:"Alice Smith" -to:"Bob Lee" -subject:"weekly report" -account:"My Work" -folder:"Old Mail" from:"Carol King" after:7d';
  assert.equal(sanitizeFilters(raw), raw);
  const q = parseSearchQuery(sanitizeFilters(raw));
  assert.deepEqual([q.notFrom, q.notTo, q.notSubject, q.notAccount, q.notFolder], [['Alice Smith'], ['Bob Lee'], ['weekly report'], ['My Work'], ['Old Mail']]);
  assert.deepEqual([q.from, q.to, q.subject, q.account, q.folder, q.terms, q.excludes], [['Carol King'], [], [], [], [], [], []]);
});

test('不带引号的排除条件照旧；自然语言和未知前缀去掉', () => {
  assert.equal(sanitizeFilters('-from:alice -is:unread -category:marketing'), '-from:alice -is:unread -category:marketing');
  assert.equal(sanitizeFilters('上周 的 邮件 -"Alice Smith" -foo:"a b" --from:"a b" from:bob'), 'from:bob');
});
