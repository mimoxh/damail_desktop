/**
 * 写信界面的附件列表（web/src/lib/draftAttachments.ts）
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { removeAttachmentUrl, visibleAttachments, withoutAttachment } from '../src/lib/draftAttachments.ts';

const att = (name: string, cid?: string) => ({ path: `7/${name}`, filename: name, contentType: 'image/png', size: 1, ...(cid ? { cid } : {}) });
const [a, b, c] = [att('A'), att('B'), att('C')];

test('连着删 A、B：响应先后颠倒也只剩 C', () => {
  assert.deepEqual(withoutAttachment(withoutAttachment([a, b, c], b.path), a.path), [c]);
  assert.deepEqual(withoutAttachment([b, c], a.path), [b, c], '重复删除不影响其他附件');
});

test('删除请求按 path 指定附件', () => {
  const url = new URL(removeAttachmentUrl(7, '7/ab-报价 & 1.pdf'), 'http://localhost');
  assert.equal(url.pathname, '/api/v1/drafts/7/attachments/0');
  assert.equal(url.searchParams.get('path'), '7/ab-报价 & 1.pdf');
});

test('引用原文里的内嵌图片不列出来', () => {
  assert.deepEqual(visibleAttachments([a, att('logo', 'quote1@x'), b]), [a, b]);
});
