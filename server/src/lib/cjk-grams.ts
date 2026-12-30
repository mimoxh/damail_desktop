/**
 * 中日韩短词的搜索索引：把文字拆成单字和相邻两字，编码成整数。
 *
 * pg_trgm 按三个字符建索引，「发票」这样一两个字的词用不上，只能逐封扫描正文；
 * 这里的单字、双字正好补上。用整数而不是文本：文本数组建索引要按语言规则比较，慢得多。
 */

/** 汉字（含扩展 A）、假名、谚文音节：起止码位，按顺序连续编号 */
const RANGES = [
  [0x3400, 0x9fff],
  [0x3040, 0x30ff],
  [0xac00, 0xd7a3],
] as const;
const SIZE = RANGES.reduce((n, [from, to]) => n + to - from + 1, 0);

function indexOf(code: number): number {
  let base = 0;
  for (const [from, to] of RANGES) {
    if (code >= from && code <= to) return base + code - from;
    base += to - from + 1;
  }
  return -1;
}

/** 文字里出现过的单字和相邻两字，去重。编号不超过 SIZE + SIZE²（约 15 亿），int4 放得下 */
export function cjkGrams(text: string): number[] {
  const out = new Set<number>();
  let prev = -1;
  // 这几段都在基本平面内，按 UTF-16 单元遍历即可；代理对会被当成其他字符断开
  for (let i = 0; i < text.length; i++) {
    const cur = indexOf(text.charCodeAt(i));
    if (cur >= 0) {
      out.add(cur);
      if (prev >= 0) out.add(SIZE + prev * SIZE + cur);
    }
    prev = cur;
  }
  return [...out];
}

/**
 * 一两个字的搜索词要匹配的编号；三个字以上的由三元组索引处理，返回 null。
 * exact 表示命中编号就等于包含这个词；「5月」这种只有一个字能编号的，还要再核对原文
 */
export function shortTermGrams(term: string): { grams: number[]; exact: boolean } | null {
  if ([...term].length > 2) return null;
  const grams = cjkGrams(term);
  if (!grams.length) return null;
  const pair = grams.filter((g) => g >= SIZE);
  // 有双字时只查双字，单字必然包含在内
  return { grams: pair.length ? pair : grams, exact: [...term].every((c) => indexOf(c.codePointAt(0)!) >= 0) };
}

/** 不含任何区分大小写的字符：LIKE 和 ILIKE 结果相同，而 ILIKE 要先把整篇正文转成小写。拿不准的一律算区分 */
export const isCaseless = (term: string) => [...term].every((c) => indexOf(c.codePointAt(0)!) >= 0 || /[\x20-\x40[-`{-~]/.test(c));
