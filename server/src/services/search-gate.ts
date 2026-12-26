import { L } from '../i18n/context.js';
import { ActionError } from '../lib/action-error.js';
import type { Caller } from '../lib/caller.js';

export type SearchLimits = {
  /** 同时执行的搜索总数 */
  total: number;
  /** 其中 API Key 和 OAuth 授权合计最多占几个，剩下的只给网页用 */
  external: number;
  /** 单个调用方（一个用户、一个 API Key 或一个 OAuth 授权）同时执行几个 */
  perCaller: number;
  /** 排队总数、单个调用方的排队数、最长等待时间 */
  queue: number;
  queuePerCaller: number;
  waitMs: number;
};

/** 按连接池大小算：搜索最多占四成连接，其余留给列表、登录、同步等查询 */
export function searchLimits(poolSize: number): SearchLimits {
  const total = Math.max(2, Math.floor(poolSize * 0.4));
  return { total, external: total - 1, perCaller: Math.max(1, Math.floor(total / 2)), queue: 60, queuePerCaller: 20, waitMs: 10_000 };
}

type Waiter = { caller: Caller; grant: () => void };

/**
 * 限制同时执行的搜索。先取得名额再向连接池要连接，排队期间不占连接。
 * 先到先得，但会跳过暂时没有名额的调用方，一个调用方排得再多也不会挡住别人。只在本进程内生效。
 */
export class SearchGate {
  private running: Caller[] = [];
  private waiters: Waiter[] = [];

  constructor(readonly limits: SearchLimits) {}

  get status() {
    return { running: this.running.length, waiting: this.waiters.length };
  }

  /** 占一个名额执行 fn，无论成功还是失败都会释放 */
  async run<T>(caller: Caller, fn: () => Promise<T>): Promise<T> {
    // 能放行的等待者在释放名额时已经放行了，所以这里直接占用不算插队
    if (this.hasRoom(caller)) this.running.push(caller);
    else await this.wait(caller);
    try {
      return await fn();
    } finally {
      this.release(caller);
    }
  }

  private hasRoom(caller: Caller) {
    const { total, external, perCaller } = this.limits;
    return (
      this.running.length < total &&
      this.running.filter((c) => c.key === caller.key).length < perCaller &&
      (!caller.external || this.running.filter((c) => c.external).length < external)
    );
  }

  private wait(caller: Caller) {
    const { queue, queuePerCaller, waitMs } = this.limits;
    if (this.waiters.filter((w) => w.caller.key === caller.key).length >= queuePerCaller)
      throw new ActionError(L('同时进行的搜索太多，请等前面的搜索完成后再试', 'Too many searches at once. Wait for the earlier ones to finish and try again'), 429);
    if (this.waiters.length >= queue) throw busy();
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        caller,
        grant: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(busy());
      }, waitMs);
      this.waiters.push(waiter);
    });
  }

  private release(caller: Caller) {
    this.running.splice(this.running.indexOf(caller), 1);
    // 放行时就登记名额，不等对方的 Promise 继续执行，否则中间可能超额
    for (const w of [...this.waiters]) {
      if (this.running.length >= this.limits.total) break;
      if (!this.hasRoom(w.caller)) continue;
      this.waiters.splice(this.waiters.indexOf(w), 1);
      this.running.push(w.caller);
      w.grant();
    }
  }
}

const busy = () => new ActionError(L('搜索繁忙，请稍后再试', 'Search is busy. Try again shortly'), 503);
