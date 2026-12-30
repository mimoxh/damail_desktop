import type { MessageSecurity, SecurityLinkFlag } from '../api';

// 和服务端 phishing.ts 保持一致的二级公共后缀，用来高亮主域名和比较显示域名与真实域名
const SECOND_LEVEL = new Set(
  (
    'co.uk org.uk ac.uk gov.uk me.uk com.au net.au org.au edu.au gov.au com.cn net.cn org.cn gov.cn edu.cn ' +
    'com.hk com.tw com.sg com.my com.ph com.vn com.br com.mx com.ar com.co com.tr com.sa com.eg com.pk ' +
    'co.jp ne.jp or.jp ac.jp co.kr or.kr co.nz co.in co.za co.id co.il co.th amazonaws.com.cn'
  ).split(' '),
);

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const SHOWN_URL = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#]\S*)?$/i;

function isIpHost(host: string) {
  const clean = host.replace(/^\[|\]$/g, '');
  return IPV4.test(clean) || clean.includes(':');
}

export function baseDomain(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (isIpHost(h)) return h;
  const parts = h.split('.');
  if (parts.length <= 2) return h;
  const last2 = parts.slice(-2).join('.');
  return SECOND_LEVEL.has(last2) ? parts.slice(-3).join('.') : last2;
}

export type LinkInterceptInfo = {
  href: string;
  target?: string;
  host: string;
  mainDomain: string;
  flags: SecurityLinkFlag[];
  shownHost: string | null;
  isDangerousMail: boolean;
};

const XLINK_NS = 'http://www.w3.org/1999/xlink';
const SVG_NS = 'http://www.w3.org/2000/svg';
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';

/** 点击位置所在的链接；foreign 表示 SVG / MathML 里的链接 */
export type ClickedLink = { el: Element; href: string; foreign: boolean };

/**
 * 从被点击的元素往上找出所有链接，浏览器会打开的那个排在最前面。不能只用 closest('a[href]')：
 * - SVG 的 <a> 可以把地址写在 xlink:href 里，HTML 解析器会把它变成带命名空间的属性，a[href] 匹配不到；
 *   两个都有时浏览器用 href
 * - 链接可以互相嵌套，浏览器打开最里层的
 * - MathML 的任何元素带上 href，在部分浏览器里能点；Chrome 不认，会打开外层的普通链接，所以 MathML 的排在最后
 */
export function clickedLinks(start: Element | null): ClickedLink[] {
  const links: ClickedLink[] = [];
  const mathLinks: ClickedLink[] = [];
  for (let el = start; el; el = el.parentElement) {
    const tag = el.localName;
    const svg = el.namespaceURI === SVG_NS;
    const math = el.namespaceURI === MATHML_NS;
    if (!math && tag !== 'a' && (svg || tag !== 'area')) continue;
    const href = el.getAttribute('href') ?? (svg || math ? el.getAttributeNS(XLINK_NS, 'href') : null);
    if (href !== null) (math ? mathLinks : links).push({ el, href: href.trim(), foreign: svg || math });
  }
  return [...links, ...mathLinks];
}

/** 能打开的 http(s) 地址（协议相对地址补成 https），其他返回 null */
export function httpHref(raw: string): string | null {
  // 和浏览器一样先去掉换行、制表符和开头的控制字符，反斜杠当斜杠：「/\evil.example」点开就是 evil.example。
  // 服务端 phishing.ts 的 absoluteUrl 要一致，否则对不上 security.links 里的地址
  const href = raw
    .trim()
    .replace(/[\t\r\n]/g, '')
    .replace(/^[\0-\x20]+/, '')
    .replace(/^[\\/]{2}/, 'https://');
  try {
    const url = new URL(href);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * 判断点击邮件里的链接是否需要弹窗确认：
 * 1. 邮件本身判为 dangerous
 * 2. 该链接在服务端 security.links 里带风险标记（包括服务端已考虑跟踪器/官方豁免的 mismatch）
 */
export function checkLinkClick(rawHref: string, linkText: string, security: MessageSecurity | null | undefined): LinkInterceptInfo | null {
  const http = httpHref(rawHref);
  if (!http) return null;
  const parsed = new URL(http);

  const key = parsed.href.slice(0, 1000);
  const matched = security?.links.find((l) => l.href === key);
  const flags: SecurityLinkFlag[] = matched ? [...matched.flags] : [];

  const isDangerousMail = security?.verdict === 'dangerous';
  if (!isDangerousMail && !flags.length) return null;

  const parsedHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const host = (matched?.host || parsedHost).toLowerCase().replace(/^\[|\]$/g, '');
  const mainDomain = baseDomain(host);

  // 仅用于 mismatch 弹窗展示链接文字里显示的域名，不作为客户端拦截依据
  const text = linkText.replace(/\s+/g, ' ').trim();
  const shownHost = SHOWN_URL.exec(text)?.[1]?.toLowerCase() ?? null;

  return {
    href: parsed.href,
    ...(matched?.target ? { target: matched.target } : {}),
    host,
    mainDomain,
    flags,
    shownHost,
    isDangerousMail,
  };
}

/**
 * 点击邮件正文时怎么处理：
 * - confirm：需要弹窗确认。各浏览器打开的可能不是同一个链接，嵌套的链接里任何一个需要确认就弹窗
 * - open：不用确认，但要由我们在新窗口打开。<base target="_blank"> 对 SVG / MathML 链接不起作用，直接点会把正文区域换成外部网页
 * - 都没有：交给浏览器
 */
export function checkClick(start: Element | null, security: MessageSecurity | null | undefined): { confirm?: LinkInterceptInfo; open?: string } {
  const links = clickedLinks(start);
  for (const { el, href } of links) {
    const text = el.localName === 'area' ? el.getAttribute('alt') : el.textContent;
    const confirm = checkLinkClick(href, text ?? '', security);
    if (confirm) return { confirm };
  }
  const open = links.some((l) => l.foreign) ? httpHref(links[0]!.href) : null;
  return open ? { open } : {};
}

/** 把完整 URL 拆成「前缀 + 子域名 + 主域名 + 后续路径」，方便弹窗里加粗高亮主域名 */
export function splitUrlHighlight(href: string): { before: string; sub: string; main: string; after: string } {
  try {
    const url = new URL(href);
    const host = url.hostname;
    const lowerHost = host.toLowerCase().replace(/^\[|\]$/g, '');
    const main = baseDomain(lowerHost);
    const schemeEnd = href.indexOf('//');
    if (schemeEnd < 0) return { before: '', sub: '', main: href, after: '' };
    const authStart = schemeEnd + 2;
    const pathMatch = /[/?#]/.exec(href.slice(authStart));
    const authEnd = pathMatch ? authStart + pathMatch.index : href.length;
    const authority = href.slice(authStart, authEnd);
    const atIdx = authority.lastIndexOf('@');
    const hostSearchFrom = atIdx >= 0 ? authStart + atIdx + 1 : authStart;
    const hostStart = href.indexOf(host, hostSearchFrom);
    if (hostStart < 0 || hostStart >= authEnd) return { before: '', sub: '', main: href, after: '' };
    const hostEnd = hostStart + host.length;
    const before = href.slice(0, hostStart);
    const after = href.slice(hostEnd);
    const cleanHost = host.replace(/^\[|\]$/g, '');
    if (cleanHost.toLowerCase().endsWith(main) && cleanHost.length > main.length) {
      const splitAt = cleanHost.length - main.length;
      return { before, sub: cleanHost.slice(0, splitAt), main: cleanHost.slice(splitAt), after };
    }
    return { before, sub: '', main: host, after };
  } catch {
    return { before: '', sub: '', main: href, after: '' };
  }
}
