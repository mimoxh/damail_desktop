import { ArrowDownOutlined, ArrowUpOutlined, HolderOutlined, SortAscendingOutlined } from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import { App, Button, Flex, Modal, Typography } from 'antd';
import { useState } from 'react';
import { api, ApiError, type AccountSummary } from '../api';
import { intlLocale, t } from '../i18n';
import { moveAccount, sortAccountsByName } from '../lib/accountOrder';
import { accountIconDomain, colorFor } from '../lib/format';
import { SenderAvatar } from './SenderAvatar';
import { Tooltip } from './Tooltip';

type Mailbox = Pick<AccountSummary, 'id' | 'name' | 'email' | 'provider' | 'color'>;

export function AccountOrderButton({ accounts, compact }: { accounts: Mailbox[]; compact?: boolean }) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  // 打开时复制列表，后台同步刷新状态时不打断正在进行的排序。
  const [draft, setDraft] = useState<Mailbox[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const c = t.accounts;
  if (accounts.length < 2 && !open && !draft) return null;

  const close = () => {
    setOpen(false);
    setDrag(null);
  };
  const refresh = () => Promise.all(['accounts', 'admin-accounts'].map((key) => qc.invalidateQueries({ queryKey: [key] })));
  const save = async () => {
    if (!draft || saving) return;
    setSaving(true);
    try {
      await api('/api/admin/accounts/order', { method: 'PUT', body: { ids: draft.map((a) => a.id) } });
      await refresh();
      close();
      message.success(t.common.saved);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        await refresh();
        close();
      }
      message.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const openModal = () => {
    setDraft(accounts.slice());
    setOpen(true);
  };
  const sortByName = () => {
    if (draft) setDraft(sortAccountsByName(draft, intlLocale()));
  };
  const restore = () => {
    if (draft) setDraft(draft.slice().sort((a, b) => a.id - b.id));
  };
  const unchanged = !draft || (draft.length === accounts.length && draft.every((a, i) => a.id === accounts[i]?.id));
  return (
    <>
      {compact ? (
        <Tooltip title={c.reorder}>
          <Button type="text" size="small" aria-label={c.reorder} icon={<SortAscendingOutlined />} onClick={openModal} />
        </Tooltip>
      ) : (
        <Button icon={<SortAscendingOutlined />} onClick={openModal}>
          {c.reorder}
        </Button>
      )}
      <Modal
        title={c.reorder}
        open={open}
        okText={t.common.save}
        okButtonProps={{ disabled: unchanged }}
        cancelButtonProps={{ disabled: saving }}
        confirmLoading={saving}
        onOk={save}
        onCancel={() => !saving && close()}
        afterClose={() => setDraft(null)}
      >
        <Typography.Paragraph type="secondary">{c.orderHint}</Typography.Paragraph>
        <Flex gap={8} wrap style={{ marginBottom: 12 }}>
          <Button size="small" disabled={saving} onClick={sortByName}>
            {c.byName}
          </Button>
          <Button size="small" disabled={saving} onClick={restore}>
            {c.byAdded}
          </Button>
        </Flex>
        <div className="account-order">
          {draft?.map((a, i) => (
            <div
              key={a.id}
              className="account-order-row"
              draggable={!saving}
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', String(a.id));
                setDrag({ from: i, to: i });
              }}
              onDragOver={(e) => {
                if (!drag) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (i !== drag.to) setDrag({ ...drag, to: i });
              }}
              onDrop={(e) => {
                if (!drag) return;
                e.preventDefault();
                setDraft(moveAccount(draft, drag.from, i));
                setDrag(null);
              }}
              onDragEnd={() => setDrag(null)}
              style={{
                opacity: drag?.from === i ? 0.45 : 1,
                boxShadow: drag?.to === i && drag.from !== i ? `inset 0 ${drag.from < i ? -2 : 2}px var(--ant-color-primary)` : undefined,
              }}
            >
              <HolderOutlined style={{ color: 'var(--ant-color-text-tertiary)' }} />
              <SenderAvatar
                name={a.name}
                address={a.email}
                size={28}
                iconDomain={accountIconDomain(a)}
                color={a.color ?? colorFor(a.id)}
                text={a.name.trim().slice(0, 1).toUpperCase()}
              />
              <Flex vertical style={{ flex: 1, minWidth: 0 }}>
                <Typography.Text ellipsis strong>{a.name}</Typography.Text>
                <Typography.Text ellipsis type="secondary" style={{ fontSize: 12 }}>{a.email}</Typography.Text>
              </Flex>
              <Button
                type="text"
                icon={<ArrowUpOutlined />}
                disabled={saving || i === 0}
                title={c.moveUp}
                aria-label={`${c.moveUp} ${a.email}`}
                onClick={() => setDraft(moveAccount(draft, i, i - 1))}
              />
              <Button
                type="text"
                icon={<ArrowDownOutlined />}
                disabled={saving || i === draft.length - 1}
                title={c.moveDown}
                aria-label={`${c.moveDown} ${a.email}`}
                onClick={() => setDraft(moveAccount(draft, i, i + 1))}
              />
            </div>
          ))}
        </div>
      </Modal>
    </>
  );
}
