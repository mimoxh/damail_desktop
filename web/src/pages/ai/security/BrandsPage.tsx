import { PlusOutlined, SearchOutlined } from '@ant-design/icons';
import { App, Button, Empty, Flex, Form, Input, Modal, Popconfirm, Segmented, Select, Space, Switch, Table, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { CustomBrand, SecuritySettingsResponse } from '../../../api';
import { SettingsPage } from '../../../components/SettingsPage';
import { TableFill } from '../../../components/TableFill';
import { t } from '../../../i18n';
import { SecurityLoader, useSecuritySettings } from './shared';
import { Tooltip } from '../../../components/Tooltip';

// 和服务端 phishing-rules.ts 的规范化与校验一致（域名至少两段）
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const TOKEN_RE = /^[a-z0-9-]{3,40}$/;

const normalizeDomain = (v: string) =>
  v
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/^\*\./, '')
    .replace(/^@/, '')
    .replace(/\.$/, '');

const normalizeList = (values: string[] | undefined, map: (s: string) => string) => [
  ...new Set((values ?? []).map(map).filter(Boolean)),
];

function generateCustomKey(existing: Set<string>): string {
  for (;;) {
    const key = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    if (!existing.has(key)) return key;
  }
}

type SourceFilter = 'all' | 'custom' | 'builtin';

type BrandRow =
  | { kind: 'custom'; key: string; label: string; brand: CustomBrand }
  | { kind: 'builtin'; key: string; label: string; domains: string[]; extraDomains: string[]; enabled: boolean };

type ModalState =
  | { mode: 'create' }
  | { mode: 'edit-custom'; brand: CustomBrand }
  | { mode: 'edit-builtin'; key: string; label: string; builtinDomains: string[]; extraDomains: string[] };

/** 邮件安全 · 品牌规则：管理自定义品牌，以及内置品牌的启用状态和补充官方域名 */
export function SecurityBrandsPage() {
  const { query, save } = useSecuritySettings();
  return (
    <SecurityLoader query={query}>
      {(data) => <BrandsContent data={data} save={save} />}
    </SecurityLoader>
  );
}

function BrandsContent({
  data,
  save,
}: {
  data: SecuritySettingsResponse;
  save: ReturnType<typeof useSecuritySettings>['save'];
}) {
  const { message } = App.useApp();
  const [search, setSearch] = useState('');
  const [source, setSource] = useState<SourceFilter>('all');
  const [busy, setBusy] = useState(false);
  const [modal, setModal] = useState<ModalState | null>(null);
  const p = t.security.page;
  const { settings, defaults } = data;

  const disabledSet = new Set(settings.disabledBrands);

  // 自定义品牌排前面，内置品牌按规则包顺序排后面
  const allRows: BrandRow[] = [
    ...settings.customBrands.map((brand) => ({ kind: 'custom' as const, key: brand.key, label: brand.label, brand })),
    ...defaults.brands.map((b) => {
      const builtinSet = new Set(b.domains);
      const extraDomains = (settings.brandDomains[b.key] ?? []).filter((d) => !builtinSet.has(d));
      return {
        kind: 'builtin' as const,
        key: b.key,
        label: b.label,
        domains: b.domains,
        extraDomains,
        enabled: !disabledSet.has(b.key),
      };
    }),
  ];

  const keyword = search.trim().toLowerCase();
  const rows = allRows.filter((row) => {
    if (source !== 'all' && row.kind !== source) return false;
    if (!keyword) return true;
    if (row.label.toLowerCase().includes(keyword)) return true;
    if (row.kind === 'custom') {
      return (
        row.brand.names.some((n) => n.toLowerCase().includes(keyword)) ||
        row.brand.domains.some((d) => d.includes(keyword)) ||
        row.brand.tokens.some((tok) => tok.includes(keyword))
      );
    }
    return row.domains.some((d) => d.includes(keyword)) || row.extraDomains.some((d) => d.includes(keyword));
  });

  const applySave = async (patch: Parameters<typeof save>[0], done: string) => {
    setBusy(true);
    try {
      await save(patch);
      message.success(done);
      return true;
    } catch (e) {
      message.error((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const toggleBuiltin = async (key: string, enabled: boolean) => {
    const next = enabled
      ? settings.disabledBrands.filter((k) => k !== key)
      : [...settings.disabledBrands, key];
    await applySave({ disabledBrands: next }, p.brandStatusSaved);
  };

  const deleteCustom = async (key: string) => {
    const next = settings.customBrands.filter((b) => b.key !== key);
    await applySave({ customBrands: next }, p.brandDeleted);
  };

  const openCreate = () => {
    if (settings.customBrands.length >= 200) {
      message.error(p.brandMaxCount);
      return;
    }
    setModal({ mode: 'create' });
  };

  return (
    <SettingsPage
      fill
      title={p.brandsTitle}
      description={p.brandsDescription}
      extra={
        <Button type="primary" icon={<PlusOutlined />} disabled={busy} onClick={openCreate}>
          {p.brandAdd}
        </Button>
      }
    >
      <Flex justify="space-between" align="center" gap={12} wrap style={{ flex: 'none', margin: '0 0 8px', minHeight: 32 }}>
        <Typography.Text type="secondary">
          {keyword || source !== 'all' ? p.brandFiltered(rows.length, allRows.length) : p.brandTotal(allRows.length)}
        </Typography.Text>
        <div className="filter-bar">
          <Segmented
            value={source}
            onChange={(v) => setSource(v as SourceFilter)}
            options={[
              { label: p.brandSourceAll, value: 'all' },
              { label: p.brandSourceCustom, value: 'custom' },
              { label: p.brandSourceBuiltin, value: 'builtin' },
            ]}
          />
          <Input
            allowClear
            prefix={<SearchOutlined />}
            placeholder={p.brandSearch}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ width: 220 }}
          />
        </div>
      </Flex>

      <TableFill>
        {(y) => (
          <Table<BrandRow>
            size="small"
            bordered
            rowKey="key"
            dataSource={rows}
            pagination={false}
            scroll={{ x: 780, y }}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={p.brandEmpty} /> }}
            columns={[
              {
                title: p.brandCol,
                key: 'brand',
                width: 200,
                render: (_, row) => (
                  <Space size={6} wrap>
                    <Typography.Text type={row.kind === 'builtin' && !row.enabled ? 'secondary' : undefined}>
                      {row.label}
                    </Typography.Text>
                    <Tag color={row.kind === 'custom' ? 'blue' : undefined} style={{ marginInlineEnd: 0 }}>
                      {row.kind === 'custom' ? p.brandSourceCustom : p.brandSourceBuiltin}
                    </Tag>
                  </Space>
                ),
              },
              {
                title: p.brandKeywordsCol,
                key: 'keywords',
                width: 240,
                render: (_, row) =>
                  row.kind === 'custom' ? (
                    <Flex wrap gap={4}>
                      {row.brand.names.map((name) => (
                        <Tag key={name} style={{ marginInlineEnd: 0 }}>
                          {name}
                        </Tag>
                      ))}
                    </Flex>
                  ) : (
                    <Typography.Text type="secondary">{p.brandBuiltinRule}</Typography.Text>
                  ),
              },
              {
                title: p.domainsCol,
                key: 'domains',
                render: (_, row) =>
                  row.kind === 'custom' ? (
                    <Flex wrap gap={4}>
                      {row.brand.domains.map((d) => (
                        <Tag key={d} style={{ marginInlineEnd: 0 }}>
                          {d}
                        </Tag>
                      ))}
                    </Flex>
                  ) : (
                    <Flex wrap gap={4}>
                      {row.domains.map((d) => (
                        <Tag key={d} style={{ marginInlineEnd: 0 }}>
                          {d}
                        </Tag>
                      ))}
                      {row.extraDomains.map((d) => (
                        <Tooltip key={`extra:${d}`} title={p.brandExtraDomainTip}>
                          <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                            {d}
                          </Tag>
                        </Tooltip>
                      ))}
                    </Flex>
                  ),
              },
              {
                title: p.brandEnabledCol,
                key: 'enabled',
                width: 80,
                align: 'center',
                render: (_, row) =>
                  row.kind === 'builtin' ? (
                    <Switch
                      size="small"
                      checked={row.enabled}
                      disabled={busy}
                      onChange={(checked) => void toggleBuiltin(row.key, checked)}
                    />
                  ) : (
                    <Typography.Text type="secondary">—</Typography.Text>
                  ),
              },
              {
                title: p.brandActionCol,
                key: 'action',
                width: 140,
                align: 'right',
                render: (_, row) =>
                  row.kind === 'custom' ? (
                    <Space size={0}>
                      <Button
                        type="link"
                        size="small"
                        disabled={busy}
                        onClick={() => setModal({ mode: 'edit-custom', brand: row.brand })}
                      >
                        {t.common.edit}
                      </Button>
                      <Popconfirm
                        title={t.common.confirmDelete}
                        description={row.label}
                        onConfirm={() => deleteCustom(row.key)}
                      >
                        <Button type="link" size="small" danger disabled={busy}>
                          {t.common.delete}
                        </Button>
                      </Popconfirm>
                    </Space>
                  ) : (
                    <Button
                      type="link"
                      size="small"
                      disabled={busy}
                      onClick={() =>
                        setModal({
                          mode: 'edit-builtin',
                          key: row.key,
                          label: row.label,
                          builtinDomains: row.domains,
                          extraDomains: row.extraDomains,
                        })
                      }
                    >
                      {p.brandEditDomains}
                    </Button>
                  ),
              },
            ]}
          />
        )}
      </TableFill>

      <BrandModal
        modal={modal}
        customBrands={settings.customBrands}
        brandDomains={settings.brandDomains}
        busy={busy}
        onCancel={() => setModal(null)}
        onSaveCustom={async (next, created) => {
          if (await applySave({ customBrands: next }, created ? p.brandCreated : p.brandUpdated)) {
            setModal(null);
          }
        }}
        onSaveBuiltinDomains={async (next) => {
          if (await applySave({ brandDomains: next }, p.brandDomainsSaved)) {
            setModal(null);
          }
        }}
      />
    </SettingsPage>
  );
}

type CustomFormValues = { label: string; names: string[]; domains: string[]; tokens: string[] };
type BuiltinFormValues = { domains: string[] };

/** 新建/编辑自定义品牌，或为内置品牌补充官方域名 */
function BrandModal({
  modal,
  customBrands,
  brandDomains,
  busy,
  onCancel,
  onSaveCustom,
  onSaveBuiltinDomains,
}: {
  modal: ModalState | null;
  customBrands: CustomBrand[];
  brandDomains: Record<string, string[]>;
  busy: boolean;
  onCancel: () => void;
  onSaveCustom: (next: CustomBrand[], created: boolean) => Promise<void>;
  onSaveBuiltinDomains: (next: Record<string, string[]>) => Promise<void>;
}) {
  const [form] = Form.useForm<CustomFormValues & BuiltinFormValues>();
  const p = t.security.page;

  useEffect(() => {
    if (!modal) return;
    if (modal.mode === 'create') {
      form.setFieldsValue({ label: '', names: [], domains: [], tokens: [] });
    } else if (modal.mode === 'edit-custom') {
      form.setFieldsValue({
        label: modal.brand.label,
        names: modal.brand.names,
        domains: modal.brand.domains,
        tokens: modal.brand.tokens,
      });
    } else {
      form.setFieldsValue({ domains: modal.extraDomains });
    }
  }, [modal, form]);

  const title = !modal
    ? ''
    : modal.mode === 'create'
      ? p.brandAdd
      : modal.mode === 'edit-custom'
        ? p.brandEdit
        : p.brandEditDomainsTitle(modal.label);

  const handleOk = async () => {
    if (!modal) return;
    let values: CustomFormValues & BuiltinFormValues;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }

    if (modal.mode === 'edit-builtin') {
      const builtinSet = new Set(modal.builtinDomains);
      const normalized = normalizeList(values.domains, normalizeDomain).filter((d) => !builtinSet.has(d));
      const next = { ...brandDomains };
      if (normalized.length) next[modal.key] = normalized;
      else delete next[modal.key];
      await onSaveBuiltinDomains(next);
      return;
    }

    const label = values.label.trim();
    const names = normalizeList(values.names, (s) => s.trim());
    const domains = normalizeList(values.domains, normalizeDomain);
    const tokens = normalizeList(values.tokens, (s) => s.trim().toLowerCase());

    if (modal.mode === 'create') {
      const key = generateCustomKey(new Set(customBrands.map((b) => b.key)));
      await onSaveCustom([...customBrands, { key, label, names, domains, tokens }], true);
    } else {
      const next = customBrands.map((b) =>
        b.key === modal.brand.key ? { key: b.key, label, names, domains, tokens } : b,
      );
      await onSaveCustom(next, false);
    }
  };

  const editingKey = modal?.mode === 'edit-custom' ? modal.brand.key : null;

  return (
    <Modal
      open={modal !== null}
      title={title}
      onCancel={onCancel}
      onOk={() => void handleOk()}
      confirmLoading={busy}
      destroyOnHidden
      styles={{ body: { maxHeight: 'calc(100dvh - 200px)', overflowY: 'auto' } }}
      okText={t.common.save}
      cancelText={t.common.cancel}
    >
      <Form form={form} layout="vertical" preserve={false}>
        {modal?.mode === 'edit-builtin' ? (
          <>
            <Form.Item label={p.brandBuiltinDomains}>
              <Flex wrap gap={4}>
                {modal.builtinDomains.map((d) => (
                  <Tag key={d} style={{ marginInlineEnd: 0 }}>
                    {d}
                  </Tag>
                ))}
              </Flex>
            </Form.Item>
            <Form.Item
              name="domains"
              label={p.brandExtraDomains}
              extra={p.brandExtraDomainsHelp}
              rules={[
                {
                  validator: async (_, raw: string[] | undefined) => {
                    const rawItems = (raw ?? []).map((s) => s.trim()).filter(Boolean);
                    for (const item of rawItems) {
                      const norm = normalizeDomain(item);
                      if (!norm || !HOST_RE.test(norm)) throw new Error(p.brandDomainInvalid(item));
                    }
                    const items = [...new Set(rawItems.map(normalizeDomain))];
                    if (items.length > 50) throw new Error(p.brandDomainsMax);
                  },
                },
              ]}
            >
              <Select
                mode="tags"
                open={false}
                suffixIcon={null}
                tokenSeparators={[',', '，', '\n', ' ']}
                placeholder={p.brandExtraDomainsPlaceholder}
              />
            </Form.Item>
          </>
        ) : (
          <>
            <Form.Item
              name="label"
              label={p.brandLabel}
              required
              rules={[
                {
                  validator: async (_, raw: string | undefined) => {
                    const v = (raw ?? '').trim();
                    if (!v) throw new Error(p.brandLabelRequired);
                    if (v.length > 60) throw new Error(p.brandLabelMax);
                    const lower = v.toLowerCase();
                    if (customBrands.some((b) => b.key !== editingKey && b.label.toLowerCase() === lower)) {
                      throw new Error(p.brandLabelDuplicate);
                    }
                  },
                },
              ]}
            >
              <Input maxLength={60} placeholder={p.brandLabelPlaceholder} />
            </Form.Item>

            <Form.Item
              name="names"
              label={p.brandNames}
              required
              extra={p.brandNamesHelp}
              rules={[
                {
                  validator: async (_, raw: string[] | undefined) => {
                    const items = normalizeList(raw, (s) => s.trim());
                    if (!items.length) throw new Error(p.brandNamesRequired);
                    if (items.length > 20) throw new Error(p.brandNamesMax);
                    const tooLong = items.find((s) => s.length > 60);
                    if (tooLong) throw new Error(p.brandNameTooLong(tooLong));
                  },
                },
              ]}
            >
              <Select
                mode="tags"
                open={false}
                suffixIcon={null}
                tokenSeparators={[',', '，', '\n']}
                placeholder={p.brandNamesPlaceholder}
              />
            </Form.Item>

            <Form.Item
              name="domains"
              label={p.brandDomains}
              required
              extra={p.brandDomainsHelp}
              rules={[
                {
                  validator: async (_, raw: string[] | undefined) => {
                    const rawItems = (raw ?? []).map((s) => s.trim()).filter(Boolean);
                    if (!rawItems.length) throw new Error(p.brandDomainsRequired);
                    for (const item of rawItems) {
                      const norm = normalizeDomain(item);
                      if (!norm || !HOST_RE.test(norm)) throw new Error(p.brandDomainInvalid(item));
                    }
                    const items = [...new Set(rawItems.map(normalizeDomain))];
                    if (items.length > 50) throw new Error(p.brandDomainsMax);
                  },
                },
              ]}
            >
              <Select
                mode="tags"
                open={false}
                suffixIcon={null}
                tokenSeparators={[',', '，', '\n', ' ']}
                placeholder={p.brandDomainsPlaceholder}
              />
            </Form.Item>

            <Form.Item
              name="tokens"
              label={p.brandTokens}
              extra={p.brandTokensHelp}
              rules={[
                {
                  validator: async (_, raw: string[] | undefined) => {
                    const rawItems = (raw ?? []).map((s) => s.trim()).filter(Boolean);
                    for (const item of rawItems) {
                      if (!TOKEN_RE.test(item.toLowerCase())) throw new Error(p.brandTokenInvalid(item));
                    }
                    const items = [...new Set(rawItems.map((s) => s.toLowerCase()))];
                    if (items.length > 20) throw new Error(p.brandTokensMax);
                  },
                },
              ]}
            >
              <Select
                mode="tags"
                open={false}
                suffixIcon={null}
                tokenSeparators={[',', '，', '\n', ' ']}
                placeholder={p.brandTokensPlaceholder}
              />
            </Form.Item>
          </>
        )}
      </Form>
    </Modal>
  );
}
