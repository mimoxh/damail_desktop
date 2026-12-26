import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFolderTree, flattenFolderTree, isAggregateFolder, isSystemFolder, type FolderNode, type FolderSource } from '../src/lib/folderTree.ts';

const RANK = ['\\Inbox', '\\Sent', '\\Trash'];
const inbox = (f: FolderSource) => f.path.toUpperCase() === 'INBOX';
const folder = (path: string, extra: Partial<FolderSource> = {}): FolderSource => {
  const delimiter = extra.delimiter === undefined ? '/' : extra.delimiter;
  return { path, delimiter, name: delimiter ? path.split(delimiter).at(-1)! : path, specialUse: null, ...extra };
};
const build = (list: FolderSource[]) =>
  buildFolderTree(list, {
    label: (f) => f.name,
    rank: (f) => (inbox(f) ? 0 : f.specialUse ? RANK.indexOf(f.specialUse) : RANK.length),
    locale: 'en',
  });
// * 表示只用来分组的上级
type Shape = string | [string, Shape[]];
const shape = (nodes: FolderNode<FolderSource>[]): Shape[] =>
  nodes.map((n) => {
    const name = n.folder ? n.name : `*${n.name}`;
    return n.children.length ? [name, shape(n.children)] : name;
  });

test('按分隔符嵌套，系统文件夹在前，同级按名称排序', () => {
  const list = [folder('Z'), folder('A/c'), folder('A'), folder('A/a/x'), folder('A/a'), folder('Trash', { specialUse: '\\Trash' }), folder('INBOX')];
  assert.deepEqual(shape(build(list)), ['INBOX', 'Trash', ['A', [['a', ['x']], 'c']], 'Z']);
});

test('服务器没有列出的上级补成分组，并参与名称排序', () => {
  const list = [folder('A'), folder('Z'), folder('Other/b/deep'), folder('Other/a')];
  assert.deepEqual(shape(build(list)), ['A', ['*Other', ['a', ['*b', ['deep']]]], 'Z']);
});

test('全部在 INBOX 下时 INBOX 只是前缀，否则按下级显示', () => {
  const dot = { delimiter: '.' };
  const prefixed = [folder('INBOX', dot), folder('INBOX.Sent', { ...dot, specialUse: '\\Sent' }), folder('INBOX.A', dot), folder('INBOX.A.b', dot)];
  assert.deepEqual(shape(build(prefixed)), ['INBOX', 'Sent', ['A', ['b']]]);
  // INBOX 不分大小写
  assert.deepEqual(shape(build([folder('Inbox'), folder('INBOX/Project'), folder('Work')])), [['Inbox', ['Project']], 'Work']);
});

test('系统文件夹提到最外层，自建的下级仍在里面', () => {
  const list = [folder('INBOX'), folder('[Gmail]/Sent', { specialUse: '\\Sent' }), folder('[Gmail]/Sent/2024'), folder('[Gmail]/Important'), folder('Label')];
  assert.deepEqual(shape(build(list)), ['INBOX', ['Sent', ['2024']], 'Important', 'Label']);
});

test('没有分隔符时平铺，名称里带分隔符时不拆开', () => {
  assert.deepEqual(shape(build([folder('b/x', { delimiter: null }), folder('a', { delimiter: null })])), ['a', 'b/x']);
  assert.deepEqual(shape(build([folder('P'), folder('P/A/B', { name: 'A/B' })])), [['P', ['A/B']]]);
});

test('展开时保留符合条件的文件夹和它们的上级', () => {
  const rows = flattenFolderTree(build([folder('A'), folder('A/a'), folder('A/b'), folder('C')]), (f) => f.name === 'a');
  assert.deepEqual(rows.map((r) => [r.node.name, r.depth]), [['A', 0], ['a', 1]]);
});

test('收起上级后不列出下级，并记下看不到的文件夹', () => {
  const tree = build([folder('A'), folder('A/a'), folder('A/a/x'), folder('A/off'), folder('Other/b'), folder('C')]);
  const rows = (...collapsed: string[]) =>
    flattenFolderTree(tree, (f) => f.name !== 'off', (n) => collapsed.includes(n.key)).map((r) => [r.node.key, r.expandable, r.hidden.map((f) => f.path)]);
  assert.deepEqual(rows(), [['A', true, []], ['A/a', true, []], ['A/a/x', false, []], ['C', false, []], ['Other', true, []], ['Other/b', false, []]]);
  // 里外两层都收起时，外层也要算上里层看不到的；没有下级的收起无效
  assert.deepEqual(rows('A', 'A/a', 'Other', 'C'), [['A', true, ['A/a', 'A/a/x']], ['C', false, []], ['Other', true, ['Other/b']]]);
  assert.deepEqual(rows('A/a')[1], ['A/a', true, ['A/a/x']]);
});

test('汇总文件夹包括 Gmail 没有标明用途的「重要」', () => {
  const list = [folder('[Gmail]/All', { specialUse: '\\All' }), folder('Starred', { specialUse: '\\Flagged' }), folder('[Gmail]/Important'), folder('[Gmail]/Sent', { specialUse: '\\Sent' }), folder('Important')];
  assert.deepEqual(list.map(isAggregateFolder), [true, true, true, false, false]);
});

test('区分邮箱自带的文件夹和自己建的文件夹', () => {
  const system = [
    folder('INBOX'),
    folder('已发送', { specialUse: '\\Sent' }),
    folder('[Gmail]/重要'),
    folder('病毒文件夹'),
    folder('Outbox'),
  ];
  for (const f of system) assert.equal(isSystemFolder(f), true, f.path);
  for (const f of [folder('Test'), folder('Test/Test1'), folder('INBOX/客户'), folder('项目/Outbox')]) assert.equal(isSystemFolder(f), false, f.path);
});
