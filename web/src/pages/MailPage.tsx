import { useQueryClient } from '@tanstack/react-query';
import { App, Button, Empty, Flex, Segmented, Splitter, Typography, theme } from 'antd';
import { useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { api, type CurrentUser, type MailLayout } from '../api';
import { AiSearchResults } from '../components/AiSearchResults';
import { SearchBox, SearchConditions, searchLang } from '../components/SearchBox';
import { ThreadList } from '../components/ThreadList';
import { ThreadView } from '../components/ThreadView';
import { useAccounts, useFolders, useLabels } from '../hooks/data';
import { useIsCompact } from '../hooks/viewport';
import { labelHasName, labelName as nameOf } from '../components/Labels';
import { folderLabel } from '../lib/format';
import { mailSelection, selectMail } from '../lib/mailLayout';
import { categoryOfQuery, labelOfQuery, localizeQuery, normalizeQuery } from '../lib/search';
import { CATEGORY_META } from '../components/Insight';
import { t, useLocale } from '../i18n';

export function MailPage({ user }: { user: CurrentUser }) {
  const { token } = theme.useToken();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [saving, setSaving] = useState(false);
  const focus = useRef<{ threadId: string; messageId: number } | null>(null);
  // 紧凑视口（< 1024px）改为单栏：列表和详情二选一，使用 matchMedia 零首屏闪烁
  const compact = useIsCompact();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const accounts = useAccounts();
  const folders = useFolders();
  const labels = useLabels();
  const q = params.get('q') ?? '';
  // AI 搜索：自然语言描述，由模型理解后筛选
  const aiMode = params.get('ai') === '1' && Boolean(q);
  const lang = searchLang(useLocale());

  const view = params.get('view') ?? 'inbox';
  const accountId = params.get('account');
  const folderId = params.get('folder');
  const threadOnly = aiMode || (view === 'waiting' && !accountId && !folderId && !q);
  const { layout, threadId, messageId, selected } = mailSelection(params, user.mailLayout ?? 'thread', threadOnly);
  const unreadOnly = params.get('filter') === 'unread';

  const folder = folderId ? folders.data?.find((x) => String(x.id) === folderId) : undefined;
  const inTrash = folder?.specialUse === '\\Trash';
  // 某个邮箱的垃圾邮件、归档文件夹，或所有邮箱的垃圾邮件、已归档视图：列表上的「归档」换成「移回收件箱」
  const toInbox = folder ? ['\\Junk', '\\Archive'].includes(folder.specialUse ?? '') : !accountId && (view === 'junk' || view === 'archive');
  // 全部邮箱视图：同一封邮件收到多个邮箱时列表里合成一条（和服务端 listThreads 的判断一致）
  const merged = layout === 'thread' && !accountId && !folderId && !aiMode;

  let title = t.mail.views[view] ?? t.mail.mail;
  if (accountId) title = accounts.data?.find((a) => String(a.id) === accountId)?.name ?? t.mail.account;
  if (folder) {
    const acc = accounts.data?.find((a) => a.id === folder.accountId);
    title = `${acc?.name ?? ''} · ${folderLabel(folder)}`;
  }
  // 侧栏「分类」点进来的只有一个分类条件，标题直接写分类名
  const category = !aiMode && categoryOfQuery(q);
  const labelName = !aiMode && labelOfQuery(q);
  if (category) title = t.mail.categoryTitle(CATEGORY_META[category]?.label ?? category);
  else if (labelName) {
    // 链接里可能是另一种语言的名称，标题按当前语言显示
    const label = labels.data?.find((l) => labelHasName(l, labelName));
    title = t.mail.labelTitle(label ? nameOf(label) : labelName);
  } else if (q) title = aiMode ? t.mail.aiSearchTitle(q) : t.mail.searchTitle(localizeQuery(q, lang));

  // 正在搜索时标题是「搜索：…」，窄屏占位符不再拿它拼「搜索搜索：…」
  const searching = Boolean(q) && !category && !labelName;

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next);
  };

  const closeReader = () => setParams(selectMail(params));
  const changeLayout = async (next: MailLayout) => {
    if (saving || next === layout) return;
    // 从列表看完整会话，再切回来时仍然打开刚才读的那封。无选中行的外部链接回到列表。
    if (threadId) {
      if (messageId) focus.current = { threadId, messageId };
      const target = focus.current?.threadId === threadId ? focus.current.messageId : undefined;
      if (next === 'thread') setParams(selectMail(params, threadId));
      else if (target) setParams(selectMail(params, threadId, target));
      else closeReader();
    }
    if (next === user.mailLayout) return;
    const updatePreference = (mailLayout: MailLayout) => {
      qc.setQueryData<{ needsSetup: boolean; user: CurrentUser | null }>(['auth'], (old) =>
        old?.user?.id === user.id ? { ...old, user: { ...old.user, mailLayout } } : old,
      );
    };
    updatePreference(next);
    setSaving(true);
    try {
      await api('/api/auth/mail-layout', { method: 'PUT', body: { mailLayout: next } });
    } catch (e) {
      updatePreference(user.mailLayout);
      message.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const onSearch = (raw: string, ai = aiMode) => {
    // 普通搜索把中文写法换成英文语法；AI 搜索是自然语言，原样交给模型
    const value = ai ? raw.trim() : normalizeQuery(raw);
    const next = selectMail(params);
    if (value) next.set('q', value);
    else next.delete('q');
    if (ai && value) next.set('ai', '1');
    else next.delete('ai');
    setParams(next);
  };

  const threadList = aiMode ? (
    <AiSearchResults q={q} selected={selected} onSelect={(id) => setParams(selectMail(params, id))} onPlain={() => onSearch(q, false)} />
  ) : (
    <ThreadList
      key={layout}
      layout={layout}
      view={view}
      accountId={accountId}
      folderId={folderId}
      inTrash={inTrash}
      toInbox={toInbox}
      q={q}
      selected={selected}
      onSelect={(row) => {
        focus.current = { threadId: row.threadId, messageId: row.latestMessageId };
        setParams(selectMail(params, row.threadId, layout === 'list' ? row.latestMessageId : undefined));
      }}
      onRemoved={(ids) => selected && ids.includes(selected) && closeReader()}
      unreadOnly={unreadOnly}
      onUnreadOnly={(on) => setParam('filter', on ? 'unread' : null)}
    />
  );

  const reader = threadId && (
    <ThreadView
      key={`${threadId}:${messageId ?? ''}`}
      threadId={threadId}
      messageId={messageId}
      onResolveThread={(id) => {
        if (focus.current?.threadId === threadId) focus.current.threadId = id;
        setParams(selectMail(params, id, messageId), { replace: true });
      }}
      inTrash={inTrash}
      merged={merged}
      onBack={compact ? closeReader : undefined}
      onDone={closeReader}
    />
  );

  if (accounts.data && accounts.data.length === 0) {
    return (
      <Flex align="center" justify="center" style={{ height: '100%' }}>
        <Empty description={t.mail.noAccounts}>
          <Button type="primary" onClick={() => navigate('/settings/accounts?add=1')}>
            {t.mail.addFirstAccount}
          </Button>
        </Empty>
      </Flex>
    );
  }

  const showSearchBar = !(compact && reader);

  return (
    <Flex vertical className="mail-page" style={{ height: '100%' }}>
      {showSearchBar && (
        <>
          <Flex
            className="mail-search-bar"
            align="center"
            justify={compact ? 'center' : undefined}
            wrap={compact ? 'wrap' : 'nowrap'}
            gap={compact ? 8 : 12}
            style={{ padding: compact ? '8px 10px' : '10px 16px', borderBottom: `1px solid ${token.colorSplit}`, flex: 'none' }}
          >
            {!compact && (
              <Typography.Title level={5} ellipsis style={{ margin: 0, minWidth: 0, flex: '0 1 auto', maxWidth: 280 }}>
                {title}
              </Typography.Title>
            )}
            <SearchBox
              q={q}
              aiMode={aiMode}
              narrow={compact}
              placeholder={aiMode ? t.mail.aiPlaceholder : compact && !searching ? t.mail.searchIn(title) : t.mail.searchAll}
              onSearch={onSearch}
            />
            {!threadOnly && (
              <Segmented<MailLayout>
                aria-label={t.mail.layout}
                size={compact ? 'small' : 'middle'}
                disabled={saving}
                value={layout}
                options={[
                  { value: 'thread', label: t.mail.conversations },
                  { value: 'list', label: t.mail.list },
                ]}
                onChange={changeLayout}
                style={{ flex: 'none' }}
              />
            )}
          </Flex>
          {/* 搜索条件标签；侧栏点进来的单个分类、标签筛选标题已经写明，不再重复 */}
          {searching && !aiMode && (
            <div className="mail-conditions-bar" style={{ padding: '6px 16px', borderBottom: `1px solid ${token.colorSplit}`, flex: 'none' }}>
              <SearchConditions q={q} onChange={(next) => onSearch(next, false)} />
            </div>
          )}
        </>
      )}
      {compact ? (
        <div className="mail-compact-pane" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {reader || threadList}
        </div>
      ) : (
        <Splitter style={{ flex: 1, minHeight: 0 }}>
          <Splitter.Panel defaultSize="38%" min={300} max="60%">
            {threadList}
          </Splitter.Panel>
          <Splitter.Panel min={360}>
            {reader || (
              <Flex align="center" justify="center" style={{ height: '100%' }}>
                <Empty description={t.mail.selectToRead} />
              </Flex>
            )}
          </Splitter.Panel>
        </Splitter>
      )}
    </Flex>
  );
}
