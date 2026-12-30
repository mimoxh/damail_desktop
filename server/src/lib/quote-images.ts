/**
 * 回复、转发时引用原文里的内嵌图片（<img src="cid:…">）。
 * 原邮件的 Content-ID 和正文里的引用常常对不上字面：大小写不同、@ 写成 %40、带 HTML 实体，比较前先统一。
 *
 * 带引号的 src 里引号之前都是 cid，有的客户端直接用文件名，会有空格、括号、逗号（photo (1).png）；
 * url(…)、srcset 和不带引号的属性里这些字符是分隔符，不能算进去。
 */
const CID_REF =
  /(\bsrc\s*=\s*"\s*)cid:([^"]+)|(\bsrc\s*=\s*'\s*)cid:([^']+)|cid:((?:(?!&(?:quot|apos|#0*3[49]|#x0*2[27]);)[^\s"'<>(),])+)/gi;

/** 逐个改写正文里的 cid 引用，ref 是 cid: 后面的部分；返回 null 表示保持原样 */
const mapCids = (html: string, to: (ref: string) => string | null) =>
  html.replace(CID_REF, (m, p1?: string, a?: string, p2?: string, b?: string, c?: string) => {
    const next = to((a ?? b ?? c)!);
    return next === null ? m : `${p1 ?? p2 ?? ''}${next}`;
  });

const codePoint = (n: number, raw: string) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : raw);

/** Content-ID（或正文里 cid: 后面的部分）统一成可以直接比较的形式 */
export function cidKey(value: string): string {
  let s = value
    .replace(/&#x([0-9a-f]+);/gi, (m, h: string) => codePoint(parseInt(h, 16), m))
    .replace(/&#(\d+);/g, (m, n: string) => codePoint(Number(n), m))
    .replace(/&(quot|apos|lt|gt);/gi, (_, name: string) => ({ quot: '"', apos: "'", lt: '<', gt: '>' })[name.toLowerCase()]!)
    .replace(/&amp;/gi, '&');
  try {
    s = decodeURIComponent(s);
  } catch {
    // 本来就带 %，不是 URL 编码
  }
  return s.trim().replace(/^<|>$/g, '').toLowerCase();
}

/** 正文引用到的全部 cid */
export function cidRefs(html: string): Set<string> {
  return new Set([...html.matchAll(CID_REF)].map((m) => cidKey((m[2] ?? m[4] ?? m[5])!)));
}

/** 把正文里的 cid 换成新的，表里没有的原样保留 */
export function replaceCids(html: string, cids: Map<string, string>): string {
  if (!cids.size) return html;
  return mapCids(html, (ref) => {
    const cid = cids.get(cidKey(ref));
    return cid ? `cid:${cid}` : null;
  });
}

/** 标签在哪里结束（> 之后的位置），引号里的 > 不算；没有结束返回 -1 */
function tagEnd(html: string, from: number): number {
  const next = /=\s*(["'])|>/g;
  next.lastIndex = from;
  for (let m = next.exec(html); m; m = next.exec(html)) {
    if (!m[1]) return next.lastIndex;
    const close = html.indexOf(m[1], next.lastIndex);
    if (close < 0) return -1;
    next.lastIndex = close + 1;
  }
  return -1;
}

/** 把引用了这些 cid 的 <img> 换成对应的文字（HTML），背景图等其他引用清空 */
export function dropCidImages(html: string, labels: Map<string, string>): string {
  const img = /<img(?=[\s/])/gi;
  let out = '';
  let done = 0;
  for (let m = img.exec(html); m; m = img.exec(html)) {
    const end = tagEnd(html, img.lastIndex);
    // 标签没有结束，后面的内容都在这个标签里，不用再找
    if (end < 0) break;
    const ref = [...cidRefs(html.slice(m.index, end))].find((r) => labels.has(r));
    if (ref !== undefined) {
      out += html.slice(done, m.index) + labels.get(ref)!;
      done = end;
    }
    img.lastIndex = end;
  }
  return mapCids(out + html.slice(done), (ref) => (labels.has(cidKey(ref)) ? '' : null));
}

/** 能在正文里显示的图片；有的客户端把图片标成 octet-stream，按扩展名认 */
export function isImagePart(contentType: string, filename?: string | null): boolean {
  if (/^image\//i.test(contentType)) return true;
  return /^application\/octet-stream$/i.test(contentType) && (!filename || /\.(png|jpe?g|gif|webp|bmp|svg|tiff?|heic|avif|ico)$/i.test(filename));
}
