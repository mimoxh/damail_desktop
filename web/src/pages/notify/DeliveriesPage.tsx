import { ReloadOutlined } from '@ant-design/icons';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Alert, Button, Empty, Flex, Select, Table, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { useMemo, useState } from 'react';
import { api, type ChannelDelivery, type NotifyDelivery } from '../../api';
import { SettingsPage } from '../../components/SettingsPage';
import { TableFill } from '../../components/TableFill';
import { t } from '../../i18n';
import { fromNow } from '../../lib/format';
import { DELIVERY_COLOR, type ChannelList } from '../ai/ChannelsPage';

type Filter = {
  channelId?: number;
  status?: ChannelDelivery['status'];
  event?: string;
};

type DeliveryPage = { items: NotifyDelivery[]; nextBefore: number | null };

const STATUSES: ChannelDelivery['status'][] = ['queued', 'running', 'done', 'failed'];
const MONO = 'var(--ant-font-family-code)';

/** 全渠道推送记录：按渠道、状态、事件筛选，支持游标加载更多 */
export function DeliveriesPage() {
  const [filter, setFilter] = useState<Filter>({});
  const channels = useQuery({ queryKey: ['channels'], queryFn: () => api<ChannelList>('/api/admin/channels') });

  const q = useInfiniteQuery({
    queryKey: ['notify-deliveries', filter],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams();
      if (filter.channelId !== undefined) qs.set('channelId', String(filter.channelId));
      if (filter.status) qs.set('status', filter.status);
      if (filter.event) qs.set('event', filter.event);
      if (pageParam !== null) qs.set('before', String(pageParam));
      return api<DeliveryPage>(`/api/admin/notify/deliveries${qs.size ? `?${qs}` : ''}`);
    },
    getNextPageParam: (last) => last.nextBefore,
    // 停在首页时定时刷新以看到排队/发送中的变化；已翻多页时不再自动整批拉取
    refetchInterval: (query) => ((query.state.data?.pages.length ?? 0) <= 1 ? 5000 : false),
  });

  const items = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);
  const events = channels.data?.events ?? {};
  const eventLabel = (ev: string) => events[ev] ?? t.channels.extraEvents[ev] ?? ev;

  const eventOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ value: string; label: string }> = [];
    for (const [value, label] of Object.entries(events)) {
      seen.add(value);
      list.push({ value, label });
    }
    // 规则触发的通知不在订阅列表里，也放到筛选里方便定位
    if (!seen.has('rule.matched')) {
      list.push({ value: 'rule.matched', label: t.channels.extraEvents['rule.matched'] ?? 'rule.matched' });
    }
    return list;
  }, [events]);

  const d = t.channels.deliveries;

  return (
    <SettingsPage fill title={d.title} description={d.desc}>
      <div className="filter-bar" style={{ marginBottom: 12 }}>
        <Select
          allowClear
          placeholder={d.allChannels}
          style={{ width: 180 }}
          value={filter.channelId}
          onChange={(v) => setFilter((prev) => ({ ...prev, channelId: v }))}
          options={(channels.data?.items ?? []).map((c) => ({ value: c.id, label: c.name }))}
        />
        <Select
          allowClear
          placeholder={d.allStatus}
          style={{ width: 130 }}
          value={filter.status}
          onChange={(v) => setFilter((prev) => ({ ...prev, status: v }))}
          options={STATUSES.map((value) => ({ value, label: t.channels.delivery[value] }))}
        />
        <Select
          allowClear
          showSearch={{ optionFilterProp: 'label' }}
          placeholder={d.allEvents}
          style={{ width: 240 }}
          value={filter.event}
          onChange={(v) => setFilter((prev) => ({ ...prev, event: v }))}
          options={eventOptions}
        />
        <Button icon={<ReloadOutlined />} loading={q.isFetching && !q.isFetchingNextPage} onClick={() => void q.refetch()}>
          {t.common.refresh}
        </Button>
      </div>

      {q.isError && <Alert type="error" showIcon title={q.error.message} style={{ marginBottom: 12 }} />}

      <TableFill>
        {(y) => (
          <Table<NotifyDelivery>
            size="small"
            bordered
            rowKey="id"
            loading={q.isPending}
            dataSource={items}
            pagination={false}
            scroll={{ x: 860, y }}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={d.empty} /> }}
            columns={[
              {
                title: d.time,
                dataIndex: 'createdAt',
                width: 165,
                render: (v: string) => (
                  <div style={{ lineHeight: 1.45 }} title={dayjs(v).format('YYYY-MM-DD HH:mm:ss')}>
                    <div>{dayjs(v).format('YYYY-MM-DD HH:mm:ss')}</div>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {fromNow(v)}
                    </Typography.Text>
                  </div>
                ),
              },
              {
                title: d.channel,
                dataIndex: 'channelName',
                width: 160,
                ellipsis: true,
                render: (name: string | null, row) =>
                  name ? <span>{name}</span> : <Typography.Text type="secondary">{d.deletedChannel(row.channelId)}</Typography.Text>,
              },
              {
                title: d.event,
                dataIndex: 'event',
                width: 220,
                render: (ev: string) => {
                  const label = eventLabel(ev);
                  return (
                    <div style={{ minWidth: 0, lineHeight: 1.45 }} title={ev}>
                      <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</div>
                      {label !== ev && (
                        <Typography.Text type="secondary" style={{ fontSize: 11, fontFamily: MONO }}>
                          {ev}
                        </Typography.Text>
                      )}
                    </div>
                  );
                },
              },
              {
                title: t.channels.content,
                dataIndex: 'title',
                minWidth: 240,
                render: (title: string, row) => (
                  <div style={{ minWidth: 0, lineHeight: 1.45 }}>
                    <Typography.Text ellipsis={{ tooltip: title }} style={{ display: 'block' }}>
                      {title}
                    </Typography.Text>
                    {row.error && (
                      <Typography.Text type="danger" style={{ fontSize: 12, display: 'block', wordBreak: 'break-word' }}>
                        {row.error}
                      </Typography.Text>
                    )}
                  </div>
                ),
              },
              {
                title: t.channels.status,
                dataIndex: 'status',
                width: 110,
                render: (s: ChannelDelivery['status'], row) => (
                  <Tag color={DELIVERY_COLOR[s]} style={{ marginInlineEnd: 0 }}>
                    {t.channels.delivery[s]}
                    {row.attempts > 1 ? ` ×${row.attempts}` : ''}
                  </Tag>
                ),
              },
            ]}
          />
        )}
      </TableFill>

      {items.length > 0 && (
        <Flex justify="space-between" align="center" wrap gap={8} style={{ paddingTop: 12, flex: 'none' }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {d.loadedCount(items.length)}
          </Typography.Text>
          {q.hasNextPage ? (
            <Button size="small" loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
              {d.loadMore}
            </Button>
          ) : (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {d.noMore}
            </Typography.Text>
          )}
        </Flex>
      )}
    </SettingsPage>
  );
}
