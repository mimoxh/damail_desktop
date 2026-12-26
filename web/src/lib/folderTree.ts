export type FolderSource = { name: string; path: string; delimiter: string | null; specialUse: string | null };

/** folder 为 null 是服务器上只用来分组、本身不能存邮件的上级（如 QQ 邮箱的「其他文件夹」） */
export type FolderNode<T> = { key: string; name: string; folder: T | null; children: FolderNode<T>[] };

type Options<T> = {
  label: (f: T) => string;
  /** 系统文件夹的先后顺序，自定义文件夹都返回同一个最大值 */
  rank: (f: T) => number;
  locale?: string;
};

// Gmail 放系统文件夹的容器，没有意义，不显示成一层
const GMAIL_ROOT = /^\[(Gmail|Google Mail)\]$/;

/** Gmail 的「所有邮件」：Gmail 归档只是去掉收件箱标签，归档的邮件都在这里 */
export const isGmailAllMail = (f: { path: string; specialUse: string | null }) => f.specialUse === '\\All' && /^\[(Gmail|Google Mail)\]\//.test(f.path);

/** 汇总文件夹（所有邮件、已加星标、Gmail 的「重要」）里的邮件都是其他文件夹里的副本，批量开启同步时跳过，和服务器端一致 */
export const isAggregateFolder = (f: FolderSource) =>
  f.specialUse ? f.specialUse === '\\All' || f.specialUse === '\\Flagged' : /^\[(Gmail|Google Mail)\]\//.test(f.path);

// 服务商自带、但没有标明用途的文件夹：网易的「病毒文件夹」、微软的「发件箱」和「对话历史记录」
const BUILT_IN = new Set(['病毒文件夹', 'virus items', '发件箱', 'outbox', '对话历史记录', 'conversation history']);

/** 邮箱自带的文件夹，其余的是用户自己建的 */
export const isSystemFolder = (f: FolderSource) => !!f.specialUse || isInbox(f.path) || isAggregateFolder(f) || BUILT_IN.has(f.path.toLowerCase());

const isInbox = (path: string) => path.toUpperCase() === 'INBOX';

/**
 * 按服务器上的层级排成树。系统文件夹始终在最外层（Gmail 的都在 [Gmail] 下面，按层级排反而难找），
 * 它们的下级文件夹照常放在里面。
 */
export function buildFolderTree<T extends FolderSource>(list: readonly T[], { label, rank, locale }: Options<T>): FolderNode<T>[] {
  // INBOX 不分大小写，作为上级时也要能对上
  const norm = (path: string, delimiter: string) => {
    const [head = '', ...rest] = path.split(delimiter);
    return isInbox(head) ? ['INBOX', ...rest].join(delimiter) : path;
  };
  // 有的服务器把所有文件夹都放在 INBOX 下面，这时 INBOX 只是前缀，不算一层
  const others = list.filter((f) => !isInbox(f.path));
  const prefixed = others.length > 0 && others.every((f) => f.delimiter && norm(f.path, f.delimiter).startsWith(`INBOX${f.delimiter}`));

  const nodes = new Map<string, FolderNode<T>>();
  for (const f of list) {
    const key = f.delimiter ? norm(f.path, f.delimiter) : f.path;
    nodes.set(key, { key, name: label(f), folder: f, children: [] });
  }

  const roots: FolderNode<T>[] = [];
  const attach = (node: FolderNode<T>, parentPath: string, delimiter: string) => {
    if (!parentPath || GMAIL_ROOT.test(parentPath) || (prefixed && parentPath === 'INBOX')) {
      roots.push(node);
      return;
    }
    let parent = nodes.get(parentPath);
    if (!parent) {
      const at = parentPath.lastIndexOf(delimiter);
      parent = { key: parentPath, name: parentPath.slice(at < 0 ? 0 : at + delimiter.length), folder: null, children: [] };
      nodes.set(parentPath, parent);
      attach(parent, at < 0 ? '' : parentPath.slice(0, at), delimiter);
    }
    parent.children.push(node);
  };

  for (const node of [...nodes.values()]) {
    const f = node.folder!;
    // 名称里可能带分隔符（微软允许 A/B 这样的名称），按名称截出上级路径，不直接拆分整个路径
    const suffix = `${f.delimiter ?? ''}${f.name}`;
    const nested = f.delimiter && !f.specialUse && node.key.endsWith(suffix);
    attach(node, nested ? node.key.slice(0, -suffix.length) : '', f.delimiter ?? '');
  }

  const order = (n: FolderNode<T>) => (n.folder ? rank(n.folder) : Number.MAX_SAFE_INTEGER);
  const custom = Math.max(0, ...list.map(rank));
  const sort = (level: FolderNode<T>[]) => {
    level.sort((a, b) => Math.min(order(a), custom) - Math.min(order(b), custom) || a.name.localeCompare(b.name, locale));
    for (const n of level) sort(n.children);
    return level;
  };
  return sort(roots);
}

/** expandable 表示有下级可以收起；hidden 是收起后看不到的下级文件夹 */
export type FolderTreeRow<T> = { node: FolderNode<T>; depth: number; expandable: boolean; hidden: T[] };

/** 展开成带层级的列表。只保留符合条件的文件夹，以及通向它们的上级；收起的上级不列出下级 */
export function flattenFolderTree<T>(
  tree: readonly FolderNode<T>[],
  keep: (f: T) => boolean = () => true,
  isCollapsed: (n: FolderNode<T>) => boolean = () => false,
  depth = 0,
): FolderTreeRow<T>[] {
  return tree.flatMap((node) => {
    const children = flattenFolderTree(node.children, keep, isCollapsed, depth + 1);
    const expandable = children.length > 0;
    if (!expandable && !(node.folder && keep(node.folder))) return [];
    if (!expandable || !isCollapsed(node)) return [{ node, depth, expandable, hidden: [] }, ...children];
    const hidden = children.flatMap((c) => [...(c.node.folder && keep(c.node.folder) ? [c.node.folder] : []), ...c.hidden]);
    return [{ node, depth, expandable, hidden }];
  });
}

type ArchiveFolder = { accountId: number; path: string; specialUse: string | null; syncEnabled: boolean; syncArchived: boolean };

/** 邮箱里存放归档邮件的文件夹。gmail 为 true 时是「所有邮件」，归档邮件只是其中一部分 */
export type ArchiveSource<A, F> = { account: A; folder: F; gmail: boolean; synced: boolean };

/** 找出每个邮箱的归档文件夹，以及归档邮件有没有开启同步。没有归档文件夹的邮箱不算 */
export function archiveSources<A extends { id: number; enabled: boolean }, F extends ArchiveFolder>(accounts: readonly A[], folders: readonly F[]): ArchiveSource<A, F>[] {
  return accounts
    .filter((a) => a.enabled)
    .flatMap((account): ArchiveSource<A, F>[] => {
      const own = folders.filter((f) => f.accountId === account.id);
      const archive = own.find((f) => f.specialUse === '\\Archive');
      if (archive) return [{ account, folder: archive, gmail: false, synced: archive.syncEnabled }];
      const all = own.find(isGmailAllMail);
      return all ? [{ account, folder: all, gmail: true, synced: all.syncEnabled || all.syncArchived }] : [];
    });
}

/** 开启归档同步要改的开关 */
export const archiveSyncPatch = (s: { gmail: boolean }) => (s.gmail ? { syncArchived: true } : { syncEnabled: true });
