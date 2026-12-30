/**
 * 前端链接拦截判断和主域名高亮拆分（web/src/lib/securityLink.ts）
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { baseDomain, checkClick, checkLinkClick, clickedLinks, httpHref, splitUrlHighlight } from '../src/lib/securityLink.ts';

describe('securityLink', () => {
  test('baseDomain 正确保留二级公共后缀', () => {
    assert.equal(baseDomain('mail.example.com.au'), 'example.com.au');
    assert.equal(baseDomain('aws.amazon.com'), 'amazon.com');
    assert.equal(baseDomain('192.0.2.1'), '192.0.2.1');
  });

  test('dangerous 邮件里的任意 http(s) 链接都拦截，非 http 链接不拦截', () => {
    const sec = { verdict: 'dangerous' as const, score: 85, signals: [], links: [], auth: null, source: 'rules' as const };
    const hit = checkLinkClick('https://example.org/help', 'Help', sec);
    assert.ok(hit);
    assert.equal(hit.href, 'https://example.org/help');
    assert.equal(hit.host, 'example.org');
    assert.equal(hit.mainDomain, 'example.org');
    assert.equal(hit.target, undefined);
    assert.equal(hit.isDangerousMail, true);
    assert.equal(checkLinkClick('mailto:test@example.org', 'Mail', sec), null);
  });

  test('客户端不再自行计算 mismatch，也不拆包任意查询参数中的网址', () => {
    const safe = { verdict: 'safe' as const, score: 0, signals: [], links: [], auth: null, source: 'rules' as const };
    assert.equal(checkLinkClick('https://docs.example.org/page', 'Docs', safe), null);
    // 即使文字像域名（例如 Next.js 或外部网址），服务端未标记时也不误拦
    assert.equal(checkLinkClick('https://newsletter.example.org/click', 'Next.js', safe), null);
    assert.equal(checkLinkClick('https://evil.example/login', 'https://www.paypal.com/signin', safe), null);

    // 攻击者附加 ?x=https://www.paypal.com 不会改变 href/host/mainDomain，也不会拆包去匹配 paypal.com
    const spoofHref = 'https://evil.example/login?x=https://www.paypal.com';
    const dangerous = { verdict: 'dangerous' as const, score: 90, signals: [], links: [], auth: null, source: 'rules' as const };
    const hit = checkLinkClick(spoofHref, 'Sign in', dangerous);
    assert.ok(hit);
    assert.equal(hit.href, spoofHref);
    assert.equal(hit.host, 'evil.example');
    assert.equal(hit.mainDomain, 'evil.example');
    assert.equal(hit.target, undefined);

    const onlyPaypalFlagged = {
      verdict: 'suspicious' as const,
      score: 40,
      signals: [],
      links: [{ href: 'https://www.paypal.com/', host: 'www.paypal.com', text: 'PayPal', flags: ['hosted' as const] }],
      auth: null,
      source: 'rules' as const,
    };
    assert.equal(checkLinkClick(spoofHref, 'PayPal', onlyPaypalFlagged), null);
  });

  test('按原始 href 匹配服务端标记并保留原始 href 与服务端 target', () => {
    const inner = 'https://bucket.s3.us-east-1.amazonaws.com/login';
    const wrapped = `https://nam01.safelinks.protection.outlook.com/?url=${encodeURIComponent(inner)}`;
    const hit = checkLinkClick(wrapped, 'https://www.paypal.com/signin', {
      verdict: 'suspicious',
      score: 35,
      signals: [],
      links: [
        {
          href: wrapped,
          target: inner,
          host: 'bucket.s3.us-east-1.amazonaws.com',
          text: 'https://www.paypal.com/signin',
          flags: ['hosted', 'mismatch'],
        },
      ],
      auth: null,
      source: 'rules',
    });
    assert.ok(hit);
    assert.equal(hit.href, wrapped);
    assert.equal(hit.target, inner);
    assert.equal(hit.host, 'bucket.s3.us-east-1.amazonaws.com');
    assert.equal(hit.mainDomain, 'amazonaws.com');
    assert.equal(hit.shownHost, 'www.paypal.com');
    assert.deepEqual(hit.flags, ['hosted', 'mismatch']);
  });

  test('协议相对链接 // 补全为 https: 后匹配服务端记录', () => {
    const resolved = 'https://bucket.s3.us-east-1.amazonaws.com/login';
    const hit = checkLinkClick('//bucket.s3.us-east-1.amazonaws.com/login', 'Sign in', {
      verdict: 'suspicious',
      score: 35,
      signals: [],
      links: [{ href: resolved, host: 'bucket.s3.us-east-1.amazonaws.com', text: 'Sign in', flags: ['hosted'] }],
      auth: null,
      source: 'rules',
    });
    assert.ok(hit);
    assert.equal(hit.href, resolved);
    assert.equal(hit.host, 'bucket.s3.us-east-1.amazonaws.com');
    assert.deepEqual(hit.flags, ['hosted']);
  });

  test('超长链接按前 1000 字符匹配服务端记录但返回完整原始 href', () => {
    const longHref = `https://evil.example/path?p=${'a'.repeat(1200)}`;
    const hit = checkLinkClick(longHref, 'Click', {
      verdict: 'suspicious',
      score: 35,
      signals: [],
      links: [{ href: longHref.slice(0, 1000), host: 'evil.example', text: 'Click', flags: ['lookalike'] }],
      auth: null,
      source: 'rules',
    });
    assert.ok(hit);
    assert.equal(hit.href, longHref);
    assert.deepEqual(hit.flags, ['lookalike']);
  });

  test('splitUrlHighlight 高亮主域名且不被 @ userinfo 误导', () => {
    assert.deepEqual(splitUrlHighlight('https://aws.amazon.com.evil.example/login?a=1'), {
      before: 'https://',
      sub: 'aws.amazon.com.',
      main: 'evil.example',
      after: '/login?a=1',
    });
    assert.deepEqual(splitUrlHighlight('https://evil.example@evil.example/login'), {
      before: 'https://evil.example@',
      sub: '',
      main: 'evil.example',
      after: '/login',
    });
  });

  // Node 里没有 DOM，只模拟用到的几个成员；浏览器的 HTML 解析器会把 SVG 里的 xlink:href 变成 xlink 命名空间的属性
  const HTML = 'http://www.w3.org/1999/xhtml';
  const SVG = 'http://www.w3.org/2000/svg';
  const MATH = 'http://www.w3.org/1998/Math/MathML';
  const node = (localName: string, namespaceURI: string, attrs: { href?: string; xlink?: string }, parentElement: Element | null = null) =>
    ({
      localName,
      namespaceURI,
      parentElement,
      getAttribute: (k: string) => (k === 'href' ? (attrs.href ?? null) : null),
      getAttributeNS: (ns: string, k: string) => (ns === 'http://www.w3.org/1999/xlink' && k === 'href' ? (attrs.xlink ?? null) : null),
    }) as unknown as Element;
  const hit = (el: Element) => {
    const link = clickedLinks(el)[0];
    return link ? [link.href, link.foreign] : null;
  };

  test('点击 SVG 链接里的图形或文字，能找到 href 或 xlink:href', () => {
    const inSvg = (attrs: { href?: string; xlink?: string }) => node('rect', SVG, {}, node('g', SVG, {}, node('a', SVG, attrs)));
    assert.deepEqual(hit(inSvg({ xlink: ' https://evil.example/ ' })), ['https://evil.example/', true]);
    assert.deepEqual(hit(inSvg({ href: 'https://evil.example/' })), ['https://evil.example/', true]);
    assert.deepEqual(hit(inSvg({ href: 'https://a.example/', xlink: 'https://b.example/' })), ['https://a.example/', true], '两个都有时浏览器用 href');
    // <image xlink:href> 引用的是图片，要找外层的链接
    assert.deepEqual(hit(node('image', SVG, { xlink: 'cid:1' }, node('a', SVG, { xlink: 'https://evil.example/' }))), ['https://evil.example/', true]);
  });

  test('普通链接、图片热区、MathML 链接；套在里层的 SVG 链接优先', () => {
    const outer = node('a', HTML, { href: 'https://ok.example/' });
    assert.deepEqual(hit(node('b', HTML, {}, outer)), ['https://ok.example/', false]);
    assert.deepEqual(hit(node('area', HTML, { href: 'https://ok.example/' })), ['https://ok.example/', false]);
    assert.deepEqual(hit(node('a', SVG, { xlink: 'https://evil.example/' }, outer)), ['https://evil.example/', true]);
    assert.deepEqual(hit(node('mtext', MATH, { href: 'https://evil.example/' })), ['https://evil.example/', true]);
    assert.equal(hit(node('a', HTML, { xlink: 'https://evil.example/' })), null, 'HTML 的 <a> 不认 xlink:href');
    assert.equal(hit(node('p', HTML, {})), null);
  });

  const EVIL = 'https://evil.example/login';
  const OK = 'https://ok.example/';
  const mail = (verdict: 'safe' | 'suspicious' | 'dangerous', flagged: string[] = []) => ({
    verdict,
    score: 0,
    signals: [],
    links: flagged.map((href) => ({ href, host: new URL(href).hostname, text: '', flags: ['lookalike' as const] })),
    auth: null,
    source: 'rules' as const,
  });

  test('MathML 链接不能挡住外层的普通链接：Chrome 打开的是外层', () => {
    const outer = node('a', HTML, { href: EVIL });
    for (const attrs of [{ href: '#x' }, { href: '' }, { href: 'mailto:a@example.org' }, { xlink: '#x' }, { href: OK }]) {
      const el = node('mtext', MATH, {}, node('mrow', MATH, attrs, node('math', MATH, {}, outer)));
      assert.equal(clickedLinks(el)[0]?.href, EVIL);
      assert.equal(checkClick(el, mail('dangerous')).confirm?.href, EVIL, JSON.stringify(attrs));
      assert.equal(checkClick(el, mail('suspicious', [EVIL])).confirm?.href, EVIL, JSON.stringify(attrs));
    }
    // 反过来：外层正常、里层的 MathML 有风险，会打开 MathML 链接的浏览器里也要确认
    const inner = node('mtext', MATH, { href: EVIL }, node('math', MATH, {}, node('a', HTML, { href: OK })));
    assert.equal(checkClick(inner, mail('suspicious', [EVIL])).confirm?.href, EVIL);
  });

  test('嵌套的 SVG 链接：任何一层需要确认都弹窗，优先显示浏览器会打开的里层', () => {
    const nested = (inner: string, outer: string) =>
      node('text', SVG, {}, node('a', SVG, { xlink: inner }, node('svg', SVG, {}, node('a', HTML, { href: outer }))));
    assert.equal(checkClick(nested(EVIL, OK), mail('dangerous')).confirm?.href, EVIL);
    assert.equal(checkClick(nested(EVIL, OK), mail('suspicious', [EVIL])).confirm?.href, EVIL);
    assert.equal(checkClick(nested(OK, EVIL), mail('suspicious', [EVIL])).confirm?.href, EVIL);
    assert.equal(checkClick(nested('#x', EVIL), mail('dangerous')).confirm?.href, EVIL);
    const deep = node('mi', MATH, { href: '#x' }, node('a', SVG, { href: '#y' }, node('a', SVG, { href: OK }, node('a', HTML, { href: EVIL }))));
    assert.equal(checkClick(deep, mail('suspicious', [EVIL])).confirm?.href, EVIL);
  });

  test('没有风险的邮件不弹窗：普通链接交给浏览器，SVG / MathML 链接在新窗口打开', () => {
    for (const security of [mail('safe'), mail('suspicious', [EVIL]), null, undefined]) {
      const outer = node('a', HTML, { href: OK });
      assert.deepEqual(checkClick(node('b', HTML, {}, outer), security), {});
      assert.deepEqual(checkClick(node('mi', MATH, {}, node('math', MATH, {}, outer)), security), {}, '链接里没有地址的公式');
      assert.deepEqual(checkClick(node('a', SVG, { xlink: 'https://svg.example/' }, outer), security), { open: 'https://svg.example/' });
      assert.deepEqual(checkClick(node('mtext', MATH, { href: 'https://math.example/' }), security), { open: 'https://math.example/' });
      assert.deepEqual(checkClick(node('mtext', MATH, { href: '#x' }, outer), security), { open: OK }, '统一打开外层，和检查的是同一个');
      assert.deepEqual(checkClick(node('a', SVG, { href: '#x' }), security), {});
      assert.deepEqual(checkClick(node('p', HTML, {}), security), {});
    }
    assert.deepEqual(checkClick(node('a', HTML, { href: 'mailto:a@example.org' }), mail('dangerous')), {});
  });

  test('httpHref 只接受 http(s) 地址', () => {
    // 浏览器把反斜杠当斜杠，忽略制表符、换行和开头的控制字符
    for (const href of [' //evil.example/a ', '/\\evil.example/a', '\\\\evil.example/a', '/\t/evil.example/a', '\x01//evil.example/a', 'ht\ntps://evil.example/a'])
      assert.equal(httpHref(href), 'https://evil.example/a');
    assert.equal(httpHref('/evil.example/a'), null);
    for (const bad of ['mailto:a@example.org', 'javascript:0', '#top', '']) assert.equal(httpHref(bad), null);
  });
});
