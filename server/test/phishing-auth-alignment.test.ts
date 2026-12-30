/**
 * 受信任发件人的豁免要求 SPF / DKIM 通过的域名和 From 对齐；SVG / MathML 里的链接也要检查。
 * 认证头用 Gmail、Outlook、QQ、163 的真实写法。纯函数，不依赖数据库。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { compileRules, DEFAULT_PACK, securitySettingsSchema } from '../src/lib/phishing-rules.js';
import { analyzeSecurity, parseAuthResults, securityFacts, type AnalyzeInput } from '../src/lib/phishing.js';

const trusted = compileRules(DEFAULT_PACK, securitySettingsSchema.parse({ trustedSenders: ['partner.example'] }));

const phish: AnalyzeInput = {
  fromName: 'AWS Billing',
  fromAddress: 'ceo@partner.example',
  replyTo: [],
  subject: 'Action Required: Your AWS account will be suspended within 48 hours',
  textBody: 'Your payment method failed. Sign in within 48 hours to avoid account deactivation.',
  htmlBody: '<a href="https://bucket.s3.us-east-1.amazonaws.com/signin/index.html">Sign in to AWS</a>',
  attachments: [],
  headers: null,
  firstContact: true,
};

/** 是否享受了受信任豁免：规则和 AI 两条路必须一致 */
function exempt(headers: string | string[], fromAddress = phish.fromAddress) {
  const mail = { ...phish, fromAddress, headers: [headers].flat().join('\r\n') };
  const byRules = analyzeSecurity(mail, trusted).verdict === 'safe';
  assert.equal(securityFacts(mail, trusted) === null, byRules, '规则和 AI 的豁免条件不一致');
  return byRules;
}

describe('受信任发件人：通过的域名必须和 From 对齐', () => {
  test('攻击者用自己的域名通过 SPF / DKIM，不能冒充受信任发件人', () => {
    assert.equal(exempt('Authentication-Results: mx.example.net; spf=pass smtp.mailfrom=evil.example; dkim=pass header.d=evil.example; dmarc=none header.from=partner.example'), false);
    // 名字相近、把受信任域名放在前面的子域名都不算
    assert.equal(exempt('Authentication-Results: mx.example.net; spf=pass smtp.mailfrom=partner.example.evil.example; dkim=pass header.d=notpartner.example'), false);
  });

  test('Gmail：header.i、注释里的信封地址、退信的 smtp.helo', () => {
    const gmail = (dkim: string, spf: string) => [
      'Authentication-Results: mx.google.com;',
      `       dkim=pass header.i=${dkim} header.s=s1 header.b=AbCd1234;`,
      `       spf=pass (google.com: domain of ${spf} designates 192.0.2.10 as permitted sender) smtp.mailfrom=${spf};`,
      '       dmarc=none (p=NONE sp=NONE dis=NONE) header.from=partner.example',
    ];
    assert.equal(exempt(gmail('@evil.example', 'bounce@evil.example')), false);
    assert.equal(exempt(gmail('@mail.partner.example', 'bounce@evil.example')), true, 'DKIM 子域名宽松对齐');
    assert.equal(exempt(gmail('@evil.example', 'bounce@send.partner.example')), true, 'SPF 子域名宽松对齐');

    // arc 注释里转述的结果是上一跳自己写的，不能当成本机的结论
    assert.equal(exempt('Authentication-Results: mx.google.com; arc=pass (i=1 spf=pass spfdomain=partner.example dkim=pass header.d=partner.example dmarc=pass); spf=softfail smtp.mailfrom=evil.example'), false);

    const helo = (host: string) => `Authentication-Results: mx.google.com; spf=pass (google.com: domain of postmaster@${host} designates 192.0.2.10 as permitted sender) smtp.helo=${host}`;
    assert.equal(exempt(helo('mail.partner.example')), true, '信封发件人为空时看 HELO');
    assert.equal(exempt(helo('mail.evil.example')), false);
    assert.equal(exempt('Authentication-Results: mx.example.net; spf=pass smtp.mailfrom=<> smtp.helo=mail.partner.example'), true);
    assert.equal(exempt('Authentication-Results: mx.example.net; spf=pass smtp.mailfrom=a@evil.example smtp.helo=mail.partner.example'), false, '有信封发件人时 HELO 不算');
  });

  test('Outlook：没有 authserv-id，只认最上面一条', () => {
    const outlook = (domain: string, dmarc = 'none') => [
      `Authentication-Results: spf=pass (sender IP is 192.0.2.10)`,
      ` smtp.mailfrom=${domain}; dkim=pass (signature was verified)`,
      ` header.d=${domain};dmarc=${dmarc} action=none header.from=partner.example;compauth=pass reason=100`,
    ];
    assert.equal(exempt(outlook('evil.example')), false);
    assert.equal(exempt(outlook('partner.example')), true);
    assert.equal(exempt(outlook('evil.example', 'pass')), true, 'DMARC 通过就够');
    assert.deepEqual(parseAuthResults(outlook('evil.example').join('\r\n')), { spf: 'pass', dkim: 'pass', dmarc: 'none', domain: 'partner.example' });
    assert.equal(exempt([...outlook('evil.example'), 'Authentication-Results: spf=pass smtp.mailfrom=partner.example']), false, '下面的可能是发件人自己写的');
  });

  test('QQ、163 的写法：尖括号地址、dmarc=none(permerror)、smtp.mail', () => {
    const qq = (d: string) => `Authentication-Results: mx.qq.com; spf=pass smtp.mailfrom=<news@${d}>; dkim=none; dmarc=none(permerror) header.from=partner.example`;
    assert.equal(exempt(qq('evil.example')), false);
    assert.equal(exempt(qq('partner.example')), true);
    const netease = (d: string) => `Authentication-Results: mx25; spf=pass smtp.mail=news@${d}; dkim=pass header.i=@${d}`;
    assert.equal(exempt(netease('evil.example')), false);
    assert.equal(exempt(netease('partner.example')), true);
  });

  test('多个 DKIM 签名、多条同一服务器的结果：任意一个对齐且通过的就算', () => {
    const id = 'Authentication-Results: mx.example.net';
    assert.equal(exempt(`${id}; dkim=pass header.d=esp.example; dkim=pass header.d=partner.example`), true);
    assert.equal(exempt(`${id}; dkim=pass header.d=esp.example; dkim=fail header.d=partner.example`), false, '对齐的那个没有通过');
    assert.equal(exempt([`${id}; spf=pass smtp.mailfrom=esp.example`, `${id}; dkim=pass header.d=partner.example`]), true);
    assert.equal(exempt([`${id}; spf=pass smtp.mailfrom=esp.example`, 'Authentication-Results: forged.example; dkim=pass header.d=partner.example']), false);
    assert.equal(exempt(`${id}; dkim=pass header.d=evil.example header.i=@partner.example`), false, '以 header.d 为准');
  });

  /** 信任 from，邮件由 pass 通过 SPF 和 DKIM */
  const aligned = (from: string, pass: string) => {
    const rules = compileRules(DEFAULT_PACK, securitySettingsSchema.parse({ trustedSenders: [from] }));
    const headers = `Authentication-Results: mx.example.net; spf=pass smtp.mailfrom=a@${pass}; dkim=pass header.d=${pass}; dmarc=none header.from=${from}`;
    const mail = { ...phish, fromAddress: `ceo@${from}`, headers };
    const byRules = analyzeSecurity(mail, rules).verdict === 'safe';
    assert.equal(securityFacts(mail, rules) === null, byRules, '规则和 AI 的豁免条件不一致');
    return byRules;
  };

  test('同一个公共后缀、同一个多租户域名下的别人不算对齐', () => {
    for (const suffix of ['com.ua', 'kyiv.ua', 'or.th', 'gob.mx', 'asso.fr', 'tokyo.jp', 'com.de', 'uk.com', 'eu.org', 'onmicrosoft.com', 'partner.onmschina.cn', 'zendesk.com', 'amazonaws.com.cn', 'co.uk', 'com.cn', 'geek.nz', 'club.tw', 'delhi.in', 'avocat.fr', 'nsw.edu.au', 'sakura.ne.jp']) {
      assert.equal(aligned(`partner.${suffix}`, `evil.${suffix}`), false, suffix);
      assert.equal(aligned(`mail.partner.${suffix}`, `mail.evil.${suffix}`), false, suffix);
      assert.equal(aligned(`partner.${suffix}`, `partner.${suffix}`), true, suffix);
      assert.equal(aligned(`partner.${suffix}`, `mail.partner.${suffix}`), true, `${suffix} 的子域名`);
      assert.equal(aligned(`mail.partner.${suffix}`, `partner.${suffix}`), true, `${suffix} 的上级域名`);
    }
    // 上级本身就是公共后缀的不算；名字只是结尾相同的不算上下级
    for (const suffix of ['com.ua', 'or.th', 'onmicrosoft.com', 'co.uk']) assert.equal(aligned(`partner.${suffix}`, suffix), false, suffix);
    assert.equal(aligned('partner.com.ua', 'notpartner.com.ua'), false);
  });

  test('普通域名的子域名之间照常对齐', () => {
    for (const domain of ['partner.example', 'partner.com', 'partner.co.uk', 'partner.co.nz', 'partner.com.tw', 'partner.co.in', 'partner.edu.au', 'partner.com.cn', 'partner.cn', 'partner.de']) {
      assert.equal(aligned(`news.${domain}`, `mail.${domain}`), true, domain);
      assert.equal(aligned(domain, `mail.${domain}`), true, domain);
      assert.equal(aligned(`mail.${domain}`, domain), true, domain);
    }
    // 国家域名下很短的名字，或后缀列不全的国家：同级子域名从严，上下级照常
    for (const domain of ['abc.de', 'partner.jp', 'partner.it']) {
      assert.equal(aligned(domain, `mail.${domain}`), true, domain);
      assert.equal(aligned(`mail.${domain}`, domain), true, domain);
      assert.equal(aligned(`news.${domain}`, `mail.${domain}`), false, domain);
    }
  });

  test('没写是哪个域名的通过不算；认证失败时不豁免', () => {
    assert.equal(exempt('Authentication-Results: mx.example.net; spf=pass; dkim=pass'), false);
    assert.equal(exempt('Authentication-Results: mx.example.net; dkim=pass header.d=partner.example; dmarc=fail header.from=partner.example'), false);
  });

  test('信封地址里的引号、分号、括号不能伪造出另一条结果', () => {
    const local = '"x; dkim=pass header.d=partner.example; dmarc=pass"@evil.example';
    assert.equal(exempt(`Authentication-Results: mx.example.net; spf=pass smtp.mailfrom=${local}`), false);
    const closing = '"a) ; dkim=pass header.d=partner.example; dmarc=pass ("@evil.example';
    assert.equal(exempt(`Authentication-Results: mx.google.com; spf=pass (google.com: domain of ${closing} designates 192.0.2.1) smtp.mailfrom=${closing}`), false);
    assert.equal(exempt('Authentication-Results: mx.example.net; spf=pass smtp.mailfrom="ceo@partner.example"@evil.example'), false);
    assert.equal(exempt('Authentication-Results: mx.example.net; spf=pass smtp.mailfrom="a b"@partner.example'), true);
  });

  test('畸形的超长认证头不会卡住', () => {
    const start = Date.now();
    for (const junk of ['a'.repeat(200_000), '\\"'.repeat(100_000), '('.repeat(200_000), '" '.repeat(100_000)])
      parseAuthResults(Array(30).fill(`Authentication-Results: mx.example.net; ${junk}`).join('\r\n'));
    assert.ok(Date.now() - start < 3000, `${Date.now() - start} ms`);
  });
});

describe('SVG / MathML 链接', () => {
  const linksOf = (htmlBody: string) => analyzeSecurity({ ...phish, fromName: 'Friend', subject: 'hi', textBody: '', htmlBody }).links.map((l) => l.href);
  const EVIL = 'https://paypa1.com/login';

  test('xlink:href、SVG 的 href、大写属性名都能识别', () => {
    assert.deepEqual(linksOf(`<svg><a xlink:href="${EVIL}"><rect width="9" height="9"/><text>Log in</text></a></svg>`), [EVIL]);
    assert.deepEqual(linksOf(`<svg><a href="${EVIL}"><text>Log in</text></a></svg>`), [EVIL]);
    assert.deepEqual(linksOf(`<SVG><A XLINK:HREF=" ${EVIL} "><text>Log in</text></A></SVG>`), [EVIL]);
  });

  test('两个属性都有时都检查：清洗可能只去掉不合规的 href', () => {
    assert.deepEqual(linksOf(`<svg><a href="javascript:0" xlink:href="${EVIL}">x</a></svg>`), [EVIL]);
    assert.deepEqual(linksOf(`<svg><a href="https://example.org/" xlink:href="${EVIL}">x</a></svg>`), [EVIL]);
  });

  test('套在正常链接里的 SVG 链接、MathML 元素上的链接', () => {
    assert.deepEqual(linksOf(`<a href="https://example.org/">ok <svg><a xlink:href="${EVIL}"><text>Log in</text></a></svg></a>`), [EVIL]);
    assert.deepEqual(linksOf(`<math><mtext href="${EVIL}">Log in</mtext></math>`), [EVIL]);
  });

  test('大量无效链接不能把真正的链接挤出检查范围；层层嵌套不会卡住', () => {
    assert.deepEqual(linksOf(`${'<a href="mailto:a@example.org">x</a>'.repeat(400)}<svg><a xlink:href="${EVIL}">x</a></svg>`), [EVIL]);
    const start = Date.now();
    linksOf('<svg>' + '<a xlink:href="https://example.org/">'.repeat(1000) + 'x'.repeat(500_000));
    assert.ok(Date.now() - start < 3000, `${Date.now() - start} ms`);
  });
});

test('反斜杠、制表符写的协议相对地址和浏览器一样当成外部链接检查', () => {
  const check = (href: string) =>
    analyzeSecurity({ ...phish, subject: 'hi', textBody: 'hi', fromName: 'A', htmlBody: `<a href="${href}">open</a>` }, compileRules(DEFAULT_PACK, securitySettingsSchema.parse({}))).links;
  const expected = check('//paypa1.com/login');
  assert.equal(expected[0]?.href, 'https://paypa1.com/login');
  for (const href of ['/\\paypa1.com/login', '\\\\paypa1.com/login', '/&#9;/paypa1.com/login', '&#1;//paypa1.com/login']) assert.deepEqual(check(href), expected, href);
  assert.deepEqual(check('/paypa1.com/login'), []);
});
