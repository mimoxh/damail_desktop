import { eq } from 'drizzle-orm';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { settings } from '../db/schema.js';
import { decryptSecret, encryptSecret } from '../lib/crypto.js';
import type { Notice } from './notify.js';

/**
 * Web Push 渠道（RFC 8030 / 8291 / 8292）：消息用订阅方的公钥加密，用服务器的 VAPID 密钥签名后 POST 到订阅地址。
 * UnifiedPush 客户端（如安卓应用经 ntfy）和浏览器订阅用的是同一套协议。
 */

const SETTINGS_KEY = 'webpush.vapid';
// 推送服务在设备离线时最多保留一天
const TTL_SECONDS = 86_400;
// 明文上限：加密后加上 86 字节的头和 17 字节的开销，仍在推送服务通常允许的 4096 字节以内
const MAX_PAYLOAD_BYTES = 3800;
// 不是 https 的 PUBLIC_URL 不能用作 VAPID 的 sub，退回到一个固定的占位联系地址
const FALLBACK_SUBJECT = 'mailto:noreply@damail.invalid';

type StoredVapid = { publicKey: string; privateKeyEnc: string };

/**
 * 实例的 VAPID 密钥对：第一次用到时生成并保存，之后永不自动更换（换了会让所有已有订阅失效）。
 * 并发的第一次调用只会留下一对密钥：先 on conflict do nothing，再统一读取。
 */
async function vapidKeys() {
  const read = () => db.query.settings.findFirst({ where: eq(settings.key, SETTINGS_KEY) });
  let row = await read();
  if (!row) {
    const keys = generateVAPIDKeys();
    const value: StoredVapid = { publicKey: keys.publicKey, privateKeyEnc: encryptSecret(keys.privateKey) };
    await db.insert(settings).values({ key: SETTINGS_KEY, value }).onConflictDoNothing();
    row = (await read())!;
  }
  const stored = row.value as StoredVapid;
  return { publicKey: stored.publicKey, privateKey: decryptSecret(stored.privateKeyEnc) };
}

/** 客户端注册订阅时需要的 VAPID 公钥（base64url，未压缩 P-256） */
export async function vapidPublicKey() {
  return (await vapidKeys()).publicKey;
}

/** 按 code point 截取，不会把一个字符切成两半 */
function clip(text: string, max: number) {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text;
}

/**
 * 消息体和 webhook 渠道一致：`{ ...notice, timestamp }`。超出上限时先去掉 data，再缩短 body，最后缩短 title。
 * 始终产出合法的 UTF-8 和 JSON。
 */
export function webPushPayload(n: Notice, timestamp = new Date().toISOString()) {
  const size = (v: object) => Buffer.byteLength(JSON.stringify({ ...v, timestamp }));
  let notice: Notice = n;
  const shrink = (field: 'body' | 'title') => {
    if (size(notice) <= MAX_PAYLOAD_BYTES) return;
    // 二分查找还能放下的最大字符数
    let [lo, hi] = [0, Array.from(notice[field]).length];
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (size({ ...notice, [field]: clip(notice[field], mid) }) <= MAX_PAYLOAD_BYTES) lo = mid;
      else hi = mid - 1;
    }
    notice = { ...notice, [field]: clip(notice[field], lo) };
  };
  if (size(notice) > MAX_PAYLOAD_BYTES) notice = { ...notice, data: undefined };
  shrink('body');
  shrink('title');
  // 正常情况下到不了这里：url 和 copy 都很短
  if (size(notice) > MAX_PAYLOAD_BYTES) notice = { ...notice, url: undefined, copy: undefined };
  return JSON.stringify({ ...notice, timestamp });
}

/** VAPID 的 sub：PUBLIC_URL 是 https 时用它，否则用占位的 mailto 地址 */
export function vapidSubject(publicUrl = config.publicUrl) {
  return publicUrl.startsWith('https://') ? publicUrl : FALLBACK_SUBJECT;
}

/** 加密并签名，返回可以直接交给 safeRequest 的请求体和请求头（请求头名统一小写） */
export async function webPushRequest(sub: { endpoint: string; p256dh: string; auth: string }, n: Notice) {
  const { publicKey, privateKey } = await vapidKeys();
  const urgent = n.event.startsWith('message.') || n.event === 'rule.matched' || n.event === 'test';
  const details = generateRequestDetails({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, webPushPayload(n), {
    vapidDetails: { subject: vapidSubject(), publicKey, privateKey },
    contentEncoding: 'aes128gcm',
    TTL: TTL_SECONDS,
    urgency: urgent ? 'high' : 'normal',
  });
  // Content-Length 由 safeRequest 按实际请求体设置
  const headers = Object.fromEntries(
    Object.entries(details.headers)
      .filter(([k]) => k.toLowerCase() !== 'content-length')
      .map(([k, v]) => [k.toLowerCase(), String(v)]),
  );
  return { body: details.body, headers };
}
