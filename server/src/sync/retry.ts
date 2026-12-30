import { setTimeout as sleep } from 'node:timers/promises';
import { errorMessage } from '../lib/db-errors.js';

/** 启动同步时数据库可能暂时连不上：隔一会儿再试，直到成功或被停止，不会抛错 */
export async function retryUntilDone(accountId: number, signal: AbortSignal, fn: () => Promise<void>) {
  for (let delay = 2_000; !signal.aborted; delay = Math.min(delay * 2, 60_000)) {
    try {
      return await fn();
    } catch (err) {
      console.warn(`[sync:${accountId}] 启动同步失败，稍后重试：`, errorMessage(err));
    }
    await sleep(delay, undefined, { signal }).catch(() => {});
  }
}
