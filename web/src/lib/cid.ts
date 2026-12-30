/**
 * 把 HTML 里的 cid: 引用改写成附件地址，只扫描一遍：
 * 逐个附件全文替换在附件很多时是乘法级的开销，恶意邮件能借此卡死页面。
 * Content-ID 不区分大小写；没有对应附件的 cid: 原样保留。
 */
export function rewriteCids(html: string, attachments: Array<{ cid?: string | null; index: number }>, urlFor: (index: number) => string): string {
  const cids = new Map<string, string>();
  for (const att of attachments) {
    const key = att.cid?.toLowerCase();
    if (key && !cids.has(key)) cids.set(key, urlFor(att.index));
  }
  if (!cids.size) return html;
  // 带引号的 src 里引号之前都是 cid，有的客户端直接用文件名，会有空格、括号、逗号（photo (1).png）；
  // url(…)、srcset 和不带引号的属性里这些字符是分隔符，不能算进去。规则和 server/src/lib/quote-images.ts 一致
  return html.replace(
    /(\bsrc\s*=\s*"\s*)cid:([^"]+)|(\bsrc\s*=\s*'\s*)cid:([^']+)|cid:([^\s"'<>(),]+)/gi,
    (m, p1?: string, a?: string, p2?: string, b?: string, c?: string) => {
      const url = cids.get((a ?? b ?? c)!.trim().toLowerCase());
      return url === undefined ? m : `${p1 ?? p2 ?? ''}${url}`;
    },
  );
}
