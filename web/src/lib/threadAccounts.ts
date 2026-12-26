import type { AccountSummary } from '../api';

export type ThreadAccount = Pick<AccountSummary, 'id' | 'name' | 'email' | 'color'>;

/** 单邮箱或文件夹里不重复标注。合并会话按接口顺序展示，副本只统计仍可见的邮箱。 */
export function threadAccounts(ids: readonly number[], byId: ReadonlyMap<number, ThreadAccount>, scopedToSingle: boolean) {
  if (scopedToSingle || byId.size < 2) return [];
  const accounts: ThreadAccount[] = [];
  for (const id of new Set(ids)) {
    const account = byId.get(id);
    if (account) accounts.push(account);
  }
  return accounts;
}
