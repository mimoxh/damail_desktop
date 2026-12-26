/**
 * 记录正在移动和刚移动完的邮件。移动和同步走两条连接：同步向服务器查询之后、删除本地记录之前，
 * 邮件可能刚好被移走或移入，按查询结果删除会误删，丢失标签和 AI 结果。
 * 用法：查询前取 moveMark()，删除时跳过 movedSince(mark) 里的邮件，留给下一次同步核对
 */
const KEEP_MS = 10 * 60_000;
const active = new Map<number, number>();
const finished = new Map<number, { seq: number; at: number }>();
let seq = 0;

export async function whileMoving<T>(ids: number[], fn: () => Promise<T>): Promise<T> {
  for (const id of ids) active.set(id, (active.get(id) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const now = Date.now();
    for (const [id, f] of finished) if (now - f.at > KEEP_MS) finished.delete(id);
    seq++;
    for (const id of ids) {
      const n = active.get(id)! - 1;
      if (n) active.set(id, n);
      else active.delete(id);
      finished.set(id, { seq, at: now });
    }
  }
}

export const moveMark = () => seq;

/** 还在移动的，以及在 mark 之后移动完的 */
export const movedSince = (mark: number) => [...active.keys(), ...[...finished].filter(([, f]) => f.seq > mark).map(([id]) => id)];
