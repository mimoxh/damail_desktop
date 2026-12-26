import type { ParsedMail } from 'mailparser';

// JS 只认识 GMT / UTC 和美国的时区缩写。有歧义的（如 IST：印度、以色列、爱尔兰）不收，改用服务器的收信时间
const ZONES: Record<string, string> = {
  WET: '+0000',
  WEST: '+0100',
  BST: '+0100',
  CET: '+0100',
  MET: '+0100',
  MEZ: '+0100',
  CEST: '+0200',
  MEST: '+0200',
  MESZ: '+0200',
  EET: '+0200',
  EEST: '+0300',
  MSK: '+0300',
  SAST: '+0200',
  HKT: '+0800',
  SGT: '+0800',
  AWST: '+0800',
  JST: '+0900',
  KST: '+0900',
  AEST: '+1000',
  AEDT: '+1100',
  NZST: '+1200',
  NZDT: '+1300',
  AKST: '-0900',
  AKDT: '-0800',
  HST: '-1000',
};
const ZONE = new RegExp(`\\b(${Object.keys(ZONES).join('|')})\\b`, 'i');

function validDate(value: Date | string | undefined) {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** 解析 Date 头，认不出时返回 undefined */
export function parseDateHeader(value: string): Date | undefined {
  const date = validDate(value);
  // 没有时间的不替换：JS 会把单独的 +0100 当成公元 100 年
  if (date || !/\d:\d{2}/.test(value)) return date;
  // 已经写了数字时区的，缩写只是重复说明，去掉即可
  const hasOffset = /[+-]\d{2}:?\d{2}\b/.test(value);
  return validDate(value.replace(ZONE, (name) => (hasOffset ? '' : ZONES[name.toUpperCase()]!)));
}

/**
 * 邮件的日期：先看 Date 头，没有或认不出时用服务器的收信时间，都没有才返回 undefined。
 * 不能用 parsed.date：Date 头认不出时，mailparser 会填当前时间。
 */
export function mailDate(parsed: ParsedMail | null, internalDate?: Date | string): Date | undefined {
  const line = parsed?.headerLines.find((h) => h.key === 'date')?.line;
  const header = line?.slice(line.indexOf(':') + 1).replace(/\s+/g, ' ').trim();
  return (header ? parseDateHeader(header) : undefined) ?? validDate(internalDate);
}
