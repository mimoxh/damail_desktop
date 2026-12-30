/**
 * 邮件正文里 cid: 内嵌图片的改写（web/src/lib/cid.ts）
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { rewriteCids } from '../src/lib/cid.ts';

const url = (i: number) => `/att/${i}`;

describe('rewriteCids', () => {
  test('按 Content-ID 精确替换，不区分大小写，CSS url() 里也替换', () => {
    const html = '<img src="cid:Logo@x"><img src="cid:logo@x.more"><div style="background:url(cid:BG@x)"></div>';
    const out = rewriteCids(html, [{ cid: 'logo@x', index: 1 }, { cid: 'bg@x', index: 2 }], url);
    assert.equal(out, '<img src="/att/1"><img src="cid:logo@x.more"><div style="background:url(/att/2)"></div>');
  });

  test('srcset 里用逗号分隔的多张图都能替换', () => {
    const out = rewriteCids('<img srcset="cid:first@example, cid:second@example 2x">', [{ cid: 'first@example', index: 1 }, { cid: 'second@example', index: 2 }], url);
    assert.equal(out, '<img srcset="/att/1, /att/2 2x">');
  });

  test('带引号的 src 里 cid 可以有空格、括号、逗号；url() 和不带引号的属性不受影响', () => {
    const attachments = [{ cid: 'photo (1).png', index: 1 }, { cid: 'a, b.png', index: 2 }, { cid: 'bg@x', index: 3 }];
    const html = `<img src="cid:Photo (1).png" alt="x"><img src='cid:a, b.png'><div style="background:url('cid:bg@x') no-repeat"></div><img src=cid:bg@x alt=y>`;
    assert.equal(rewriteCids(html, attachments, url), `<img src="/att/1" alt="x"><img src='/att/2'><div style="background:url('/att/3') no-repeat"></div><img src=/att/3 alt=y>`);
  });

  test('没有结束的引号重复很多次也是线性时间', () => {
    for (const s of ['src="cid:', "src='cid:", 'src=', 'cid:('].map((x) => x.repeat(200_000)).concat(`src=${' '.repeat(1_000_000)}`)) {
      const started = performance.now();
      rewriteCids(s, [{ cid: 'a', index: 0 }], url);
      assert.ok(performance.now() - started < 1000, s.slice(0, 12));
    }
  });

  test('没有附件或没有匹配时原样返回', () => {
    assert.equal(rewriteCids('<img src="cid:a">', [], url), '<img src="cid:a">');
    assert.equal(rewriteCids('<img src="cid:a">', [{ cid: null, index: 0 }], url), '<img src="cid:a">');
  });

  test('大量附件和大正文也是线性时间', () => {
    const attachments = Array.from({ length: 5000 }, (_, i) => ({ cid: `img${i}@x`, index: i }));
    const html = attachments.map((a) => `<img src="cid:${a.cid}">`).join('').repeat(20);
    const started = performance.now();
    const out = rewriteCids(html, attachments, url);
    assert.ok(performance.now() - started < 1000);
    assert.ok(!out.includes('cid:'));
  });
});
