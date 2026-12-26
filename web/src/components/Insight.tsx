import { BulbOutlined, CheckOutlined, ReloadOutlined, UndoOutlined } from '@ant-design/icons';
import { App, Button, Flex, Tag, Typography, theme } from 'antd';
import { useEffect, useState, type MouseEvent } from 'react';
import { useNavigate } from 'react-router';
import { categoryQuery, NEEDS_REPLY_Q } from '../lib/search';
import { api, type Category, type Insight, type InsightBrief } from '../api';
import { intlLocale, pickText, t } from '../i18n';
import { Tooltip } from './Tooltip';

const CATEGORY_COLORS = {
  important: 'red',
  work: 'blue',
  personal: 'green',
  finance: 'gold',
  verification: 'purple',
  shipping: 'cyan',
  notification: 'default',
  social: 'geekblue',
  marketing: 'default',
  spam: 'default',
} as const;
type CategoryKey = keyof typeof CATEGORY_COLORS;

/** 服务端的分类目录（GET /api/v1/categories，useCategories 拿到后填进来）；没拿到前用本地文案 */
let catalog: Map<string, Category> | null = null;
export const setCategoryCatalog = (list: Category[]) => {
  catalog = new Map(list.map((c) => [c.key, c]));
};

/** 分类的颜色和名字；label 是 getter，按当前界面语言取 */
export const CATEGORY_META: Record<string, { label: string; color: string }> = Object.fromEntries(
  (Object.keys(CATEGORY_COLORS) as CategoryKey[]).map((k) => [
    k,
    {
      get color() {
        return catalog?.get(k)?.color ?? CATEGORY_COLORS[k];
      },
      get label() {
        return pickText(catalog?.get(k)?.i18n)?.name || t.insight.categories[k];
      },
    },
  ]),
);

export const PRIORITY_META = {
  high: {
    color: 'red',
    get label() {
      return t.insight.priority.high;
    },
  },
  normal: {
    color: 'default',
    get label() {
      return t.insight.priority.normal;
    },
  },
  low: {
    color: 'default',
    get label() {
      return t.insight.priority.low;
    },
  },
} as const;

/** 点标签筛出同类邮件：重要、需回复走现成的视图，分类用搜索 */
export const INSIGHT_LINK = {
  important: '/mail?view=important',
  needsReply: `/mail?view=inbox&q=${encodeURIComponent(NEEDS_REPLY_Q)}`,
  category: (c: string) => `/mail?view=all&q=${encodeURIComponent(categoryQuery(c))}`,
  risky: '/mail?view=risky',
};

/** 标签点击：不触发外层（列表行会打开会话），跳到筛选结果 */
function useTagLink() {
  const navigate = useNavigate();
  return (to: string, title: string) => ({
    title,
    className: 'insight-tag-link',
    onClick: (e: MouseEvent) => {
      e.stopPropagation();
      navigate(to);
    },
  });
}

/** 列表里的分类标签：高优先级和需回复额外标出，营销/通知这类低价值分类不显示，避免满屏标签；点标签筛出同类邮件 */
export function InsightTags({ insight, risk }: { insight: InsightBrief | null; risk?: 'suspicious' | 'dangerous' }) {
  const link = useTagLink();
  const style = { marginInlineEnd: 0, fontSize: 11 };
  // 安全检测的风险标签放最前面；点击去风险邮件列表
  const riskTag = risk && (
    <Tag color={risk === 'dangerous' ? 'red' : 'orange'} style={style} {...link(INSIGHT_LINK.risky, t.insight.viewRisky)}>
      {risk === 'dangerous' ? t.insight.riskDangerous : t.insight.riskSuspicious}
    </Tag>
  );
  if (!insight) return riskTag || null;
  const meta = CATEGORY_META[insight.category];
  const quiet = ['notification', 'marketing', 'spam', 'social'].includes(insight.category);
  return (
    <>
      {riskTag}
      {insight.priority === 'high' && (
        <Tag color="red" style={style} {...link(INSIGHT_LINK.important, t.insight.viewImportant)}>
          {t.insight.important}
        </Tag>
      )}
      {meta && !quiet && insight.category !== 'important' && (
        <Tag color={meta.color} style={style} {...link(INSIGHT_LINK.category(insight.category), t.insight.viewCategory(meta.label))}>
          {meta.label}
        </Tag>
      )}
      {insight.needsReply && (
        <Tag color="orange" style={style} {...link(INSIGHT_LINK.needsReply, t.insight.viewNeedsReply)}>
          {t.insight.needsReplyShort}
        </Tag>
      )}
    </>
  );
}

function money(a: Insight['extracted']['amounts'][number]) {
  let value: string;
  try {
    value = new Intl.NumberFormat(intlLocale(), { style: 'currency', currency: a.currency }).format(a.value);
  } catch {
    // 模型偶尔给出非 ISO 币种代码
    value = `${a.currency} ${a.value.toLocaleString(intlLocale(), { maximumFractionDigits: 2 })}`;
  }
  return a.label ? `${a.label} ${value}` : value;
}

/** linkable：标签可以点击筛出同类邮件（读信时用；模型测试结果里不用） */
const REANALYZE_TIMEOUT_MS = 90_000;

/**
 * 重新分析一封邮件：接口只把任务排进队列，分析完成后事件流会刷新邮件详情；
 * 摘要的生成时间变了就算完成，超时还没变就提示稍后再看
 */
export function useReanalyze(messageId: number, insightCreatedAt: string | undefined) {
  const { message } = App.useApp();
  // 点击时摘要的生成时间；null 表示没有在分析
  const [since, setSince] = useState<string | null>(null);
  useEffect(() => {
    if (since !== null && insightCreatedAt !== since) setSince(null);
  }, [since, insightCreatedAt]);
  useEffect(() => {
    if (since === null) return;
    const timer = setTimeout(() => {
      setSince(null);
      message.info(t.insight.reanalyzeSlow);
    }, REANALYZE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [since, message]);
  const start = async () => {
    try {
      await api(`/api/v1/messages/${messageId}/reanalyze`, { method: 'POST' });
      setSince(insightCreatedAt ?? '');
    } catch (e) {
      message.error((e as Error).message);
    }
  };
  return { running: since !== null, start };
}

export function InsightCard({
  insight,
  linkable = false,
  reanalyze,
  needsReplyAction,
}: {
  insight: Insight;
  linkable?: boolean;
  /** 传入时摘要右上角显示「重新分析」 */
  reanalyze?: { running: boolean; start: () => void };
  /** 传入时在「需要回复」标签旁显示「无需回复 / 恢复」操作 */
  needsReplyAction?: { loading: boolean; setDismissed: (dismissed: boolean) => void };
}) {
  const { token } = theme.useToken();
  const tagLink = useTagLink();
  const link = (to: string, title: string) => (linkable ? tagLink(to, title) : {});
  const ex = insight.extracted;
  const meta = CATEGORY_META[insight.category];
  const rows: [string, React.ReactNode][] = [];
  if (ex.codes.length)
    rows.push([
      t.insight.codes,
      <Flex gap={12} wrap key="codes">
        {ex.codes.map((c) => (
          <Typography.Text key={c} copyable strong style={{ fontSize: 16, letterSpacing: 1 }}>
            {c}
          </Typography.Text>
        ))}
      </Flex>,
    ]);
  if (ex.amounts.length) rows.push([t.insight.amounts, ex.amounts.map(money).join(t.insight.amountSep)]);
  if (ex.dueDate) rows.push([t.insight.dueDate, ex.dueDate]);
  if (ex.trackingNumbers.length)
    rows.push([
      t.insight.tracking,
      <Flex gap={12} wrap key="tracking">
        {ex.trackingNumbers.map((n) => (
          <Typography.Text key={n} copyable>
            {n}
          </Typography.Text>
        ))}
      </Flex>,
    ]);
  if (ex.actionItems.length)
    rows.push([
      t.insight.todo,
      <ul key="todo" style={{ margin: 0, paddingInlineStart: 18 }}>
        {ex.actionItems.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>,
    ]);

  return (
    <div className="insight-card">
      <Flex align="center" gap={8} wrap style={{ marginBottom: insight.summary || rows.length ? 6 : 0 }}>
        <BulbOutlined style={{ color: token.colorPrimary }} />
        <Typography.Text strong>{t.insight.aiSummary}</Typography.Text>
        {meta && (
          <Tag color={meta.color} {...link(INSIGHT_LINK.category(insight.category), t.insight.viewCategory(meta.label))}>
            {meta.label}
          </Tag>
        )}
        {insight.priority !== 'normal' && (
          <Tag color={PRIORITY_META[insight.priority].color} {...(insight.priority === 'high' ? link(INSIGHT_LINK.important, t.insight.viewImportant) : {})}>
            {t.insight.priorityTag(PRIORITY_META[insight.priority].label)}
          </Tag>
        )}
        {insight.needsReply && (
          <Flex align="center" gap={4} wrap style={{ maxWidth: '100%' }}>
            <Tag color="orange" style={{ marginInlineEnd: 0 }} {...link(INSIGHT_LINK.needsReply, t.insight.viewNeedsReply)}>
              {t.insight.needsReply}
            </Tag>
            {needsReplyAction && (
              <Tooltip title={t.insight.dismissNeedsReplyTip}>
                <Button
                  size="small"
                  type="text"
                  icon={<CheckOutlined />}
                  loading={needsReplyAction.loading}
                  onClick={() => needsReplyAction.setDismissed(true)}
                  style={{ fontSize: 12, paddingInline: 6 }}
                >
                  {t.insight.dismissNeedsReply}
                </Button>
              </Tooltip>
            )}
          </Flex>
        )}
        {!insight.needsReply && insight.replyDismissed && (
          <Flex align="center" gap={4} wrap style={{ maxWidth: '100%' }}>
            <Tag style={{ marginInlineEnd: 0, color: token.colorTextSecondary }}>{t.insight.replyDismissed}</Tag>
            {needsReplyAction && (
              <Tooltip title={t.insight.restoreNeedsReplyTip}>
                <Button
                  size="small"
                  type="text"
                  icon={<UndoOutlined />}
                  loading={needsReplyAction.loading}
                  onClick={() => needsReplyAction.setDismissed(false)}
                  style={{ fontSize: 12, paddingInline: 6 }}
                >
                  {t.insight.restoreNeedsReply}
                </Button>
              </Tooltip>
            )}
          </Flex>
        )}
        <Flex align="center" gap={6} wrap className="insight-card-meta" style={{ marginInlineStart: 'auto', minWidth: 0, maxWidth: '100%' }}>
          <Tooltip title={t.insight.generatedBy(insight.model)}>
            <Typography.Text type="secondary" ellipsis style={{ fontSize: 12, minWidth: 0 }}>
              {insight.model}
            </Typography.Text>
          </Tooltip>
          {reanalyze && (
            <Tooltip title={t.insight.reanalyzeTip}>
              <Button size="small" type="text" icon={<ReloadOutlined />} loading={reanalyze.running} onClick={reanalyze.start} style={{ fontSize: 12, flex: 'none' }}>
                {reanalyze.running ? t.insight.reanalyzing : t.insight.reanalyze}
              </Button>
            </Tooltip>
          )}
        </Flex>
      </Flex>
      {insight.summary && (
        <Typography.Paragraph className="insight-summary" style={{ marginBottom: rows.length ? 6 : 0 }}>
          {insight.summary}
        </Typography.Paragraph>
      )}
      {rows.map(([label, value]) => (
        <Flex key={label} gap={12} className="insight-row" style={{ marginTop: 4 }}>
          <Typography.Text type="secondary" className="insight-row-label" style={{ width: 64, flex: 'none' }}>
            {label}
          </Typography.Text>
          <div className="insight-row-value" style={{ minWidth: 0, flex: 1 }}>
            {value}
          </div>
        </Flex>
      ))}
    </div>
  );
}
