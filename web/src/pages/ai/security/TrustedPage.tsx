import { SearchOutlined } from '@ant-design/icons';
import { App, Button, Card, Empty, Flex, Input, Popconfirm, Table, Typography } from 'antd';
import { useState } from 'react';
import { SettingsPage } from '../../../components/SettingsPage';
import { TableFill } from '../../../components/TableFill';
import { t } from '../../../i18n';
import { SecurityLoader, useSecuritySettings } from './shared';

// 和服务端校验一致：完整邮箱地址（不允许残留 *），或至少两段的域名；@example.com、*@example.com、*.example.com 也接受
const SENDER = /^(?:[^@\s*]+@)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const normalizeSender = (v: string) =>
  v
    .trim()
    .toLowerCase()
    .replace(/^\*@/, '')
    .replace(/^\*\./, '')
    .replace(/^@/, '');

/** 邮件安全 · 信任名单：这些发件人的邮件不做钓鱼检测（认证失败的除外）。增删即时保存 */
export function SecurityTrustedPage() {
  const { message } = App.useApp();
  const { query, save } = useSecuritySettings();
  const [input, setInput] = useState('');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const p = t.security.page;

  const update = async (list: string[], done: string) => {
    setBusy(true);
    try {
      await save({ trustedSenders: list });
      message.success(done);
      return true;
    } catch (e) {
      message.error((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsPage fill title={p.trustedTitle} description={p.trustedDescription}>
      <SecurityLoader query={query}>
        {({ settings }) => {
          const current = settings.trustedSenders;

          const add = async () => {
            const items = input
              .split(/[\s,，;；]+/)
              .map(normalizeSender)
              .filter(Boolean);
            const bad = items.find((v) => !SENDER.test(v));
            if (bad) {
              message.error(p.trustedInvalid(bad));
              return;
            }
            const fresh = [...new Set(items)].filter((v) => !current.includes(v));
            if (!fresh.length) {
              message.info(p.trustedAdded(0));
              setInput('');
              return;
            }
            if (await update([...current, ...fresh], p.trustedAdded(fresh.length))) setInput('');
          };

          const keyword = search.trim().toLowerCase();
          const rows = current.filter((v) => !keyword || v.includes(keyword)).map((sender) => ({ sender }));

          return (
            <>
              <Card size="small" style={{ flex: 'none' }}>
                <Flex gap={8} align="flex-start" className="mobile-input-action-row">
                  <Input.TextArea
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onPressEnter={(e) => {
                      // 回车添加，Shift + 回车换行
                      if (e.shiftKey) return;
                      e.preventDefault();
                      void add();
                    }}
                    placeholder={p.trustedInput}
                    autoSize={{ minRows: 1, maxRows: 6 }}
                    style={{ flex: 1 }}
                  />
                  <Button type="primary" loading={busy} disabled={!input.trim()} onClick={() => void add()}>
                    {p.trustedAdd}
                  </Button>
                </Flex>
              </Card>

              <Flex justify="space-between" align="center" gap={8} wrap className="filter-bar" style={{ flex: 'none', margin: '12px 0 8px', minHeight: 32 }}>
                <Typography.Text type="secondary">{p.trustedTotal(current.length)}</Typography.Text>
                {current.length > 0 && (
                  <Input
                    allowClear
                    prefix={<SearchOutlined />}
                    placeholder={p.trustedSearch}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    style={{ width: 200 }}
                  />
                )}
              </Flex>

              <TableFill>
                {(y) => (
                  <Table
                    size="small"
                    bordered
                    rowKey="sender"
                    dataSource={rows}
                    pagination={false}
                    scroll={{ x: 480, y }}
                    locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={p.trustedEmpty} /> }}
                    columns={[
                      { title: p.trustedCol, dataIndex: 'sender' },
                      {
                        title: p.trustedKind,
                        dataIndex: 'sender',
                        key: 'kind',
                        width: 180,
                        render: (v: string) => <Typography.Text type="secondary">{v.includes('@') ? p.kindAddress : p.kindDomain}</Typography.Text>,
                      },
                      {
                        key: 'action',
                        width: 80,
                        align: 'right',
                        render: (_, { sender }) => (
                          <Popconfirm
                            title={p.remove}
                            description={sender}
                            onConfirm={() =>
                              update(
                                current.filter((v) => v !== sender),
                                p.trustedRemoved,
                              )
                            }
                          >
                            <Button type="link" size="small" danger disabled={busy}>
                              {p.remove}
                            </Button>
                          </Popconfirm>
                        ),
                      },
                    ]}
                  />
                )}
              </TableFill>
            </>
          );
        }}
      </SecurityLoader>
    </SettingsPage>
  );
}
