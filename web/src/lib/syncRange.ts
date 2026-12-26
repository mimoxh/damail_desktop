type FolderCounts = { path: string; specialUse: string | null; syncEnabled: boolean; totalCount: number; localCount: number; lastSyncAt: string | null };
type SyncRange = { status: string; syncSinceDays: number };

/**
 * 文件夹在本地是空的，但服务器上有邮件：都早于历史同步范围，没有下载。返回服务器上的封数，其他情况返回 0。
 * 只在同步空闲时判断，首次同步或回溯进行中本地也可能暂时是空的
 */
export function olderMailOnly(folder: FolderCounts | undefined, account: SyncRange | null | undefined): number {
  if (!folder || !account || account.status !== 'idle' || account.syncSinceDays === 0) return 0;
  if (!folder.syncEnabled || !folder.lastSyncAt || folder.localCount > 0) return 0;
  return folder.totalCount;
}
