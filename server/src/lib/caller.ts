import { AsyncLocalStorage } from 'node:async_hooks';

/** 当前请求是谁发起的，用来按调用方限制并发。external 是 API Key 和 OAuth 授权，网页登录和系统内部任务不算 */
export type Caller = { key: string; external: boolean };

const store = new AsyncLocalStorage<Caller>();
const SYSTEM: Caller = { key: 'system', external: false };

export const withCaller = <T>(caller: Caller, fn: () => T): T => store.run(caller, fn);
export const currentCaller = (): Caller => store.getStore() ?? SYSTEM;
