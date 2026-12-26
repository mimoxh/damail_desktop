/** 草稿的几个分类，显示在左侧面板里；名字和页头说明见 t.outbox.tabs / tabDesc */
export const DRAFT_TABS = [
  { key: 'pending', status: 'pending' },
  { key: 'drafts', status: 'draft,rejected' },
  { key: 'outbox', status: 'queued,sending' },
  { key: 'sent', status: 'sent' },
  { key: 'failed', status: 'failed' },
] as const;

/** 没指定分类时：有待审批的先看待审批，否则看草稿 */
export const defaultDraftTab = (pendingCount: number) => (pendingCount ? 'pending' : 'drafts');
