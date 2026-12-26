import { Alert, App, Button, Card, Flex, InputNumber, Space, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { SecuritySettings, SecuritySettingsResponse, SecuritySignalCode } from '../../../api';
import { SettingRow, SettingsPage } from '../../../components/SettingsPage';
import { t } from '../../../i18n';
import { SecurityLoader, useSecuritySettings } from './shared';
import { Tooltip } from '../../../components/Tooltip';

type SignalGroup = 'sender' | 'auth' | 'link' | 'attachment' | 'other';
// 和检测说明里的分组一致；规则包以后新增的信号落到「其他」
const GROUP_OF: Partial<Record<SecuritySignalCode, SignalGroup>> = {
  brand_name: 'sender',
  brand_subject: 'sender',
  display_address: 'sender',
  sender_lookalike: 'sender',
  reply_to_freemail: 'sender',
  auth_dmarc_fail: 'auth',
  auth_fail: 'auth',
  link_hosted: 'link',
  link_lookalike: 'link',
  link_ip: 'link',
  link_userinfo: 'link',
  link_punycode: 'link',
  link_mismatch: 'link',
  link_shortener: 'link',
  attachment_executable: 'attachment',
  attachment_double_ext: 'attachment',
  attachment_html: 'attachment',
  attachment_macro: 'attachment',
};
const GROUPS: SignalGroup[] = ['sender', 'auth', 'link', 'attachment', 'other'];

function groupSignals(codes: SecuritySignalCode[]): [SignalGroup, SecuritySignalCode[]][] {
  return GROUPS.map((g) => [g, codes.filter((c) => (GROUP_OF[c] ?? 'other') === g)] as [SignalGroup, SecuritySignalCode[]]).filter(
    ([, list]) => list.length > 0,
  );
}

type Draft = Pick<SecuritySettings, 'thresholds' | 'weights'>;
const draftOf = (s: SecuritySettings): Draft => ({ thresholds: s.thresholds, weights: s.weights });

/** 邮件安全 · 检测规则：分数线与每条信号的分数 */
export function SecurityRulesPage() {
  const { query, save } = useSecuritySettings();
  return (
    <SecurityLoader query={query}>
      {(data) => <RulesForm data={data} save={save} />}
    </SecurityLoader>
  );
}

function RulesForm({ data, save }: { data: SecuritySettingsResponse; save: ReturnType<typeof useSecuritySettings>['save'] }) {
  const { message } = App.useApp();
  const [draft, setDraft] = useState<Draft>(() => draftOf(data.settings));
  const [saving, setSaving] = useState(false);
  const saved = draftOf(data.settings);
  useEffect(() => setDraft(draftOf(data.settings)), [data.settings]);

  const p = t.security.page;
  const d = data.defaults;
  const thresholds = draft.thresholds ?? d.thresholds;
  const thresholdError = thresholds.suspicious >= thresholds.dangerous;
  const weak = new Set(d.weakSignals);
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);
  const customized = draft.thresholds !== null || Object.keys(draft.weights).length > 0;

  const setThreshold = (key: 'suspicious' | 'dangerous', value: number | null) => {
    const next = { ...thresholds, [key]: value ?? d.thresholds[key] };
    // 和默认一样就不存覆盖，以后内置规则包调整分数线时跟着变
    const isDefault = next.suspicious === d.thresholds.suspicious && next.dangerous === d.thresholds.dangerous;
    setDraft({ ...draft, thresholds: isDefault ? null : next });
  };

  const setWeight = (code: SecuritySignalCode, value: number | null) => {
    const weights = { ...draft.weights };
    if (value == null || value === d.weights[code]) delete weights[code];
    else weights[code] = value;
    setDraft({ ...draft, weights });
  };

  const submit = async () => {
    setSaving(true);
    try {
      await save(draft);
      message.success(t.common.saved);
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsPage
      title={p.rulesTitle}
      description={p.rulesDescription}
      extra={
        <Button type="primary" loading={saving} disabled={!changed || thresholdError} onClick={submit}>
          {p.save}
        </Button>
      }
    >
      <Flex vertical gap={16} style={{ maxWidth: 880 }}>
        {data.settings.mode !== 'rules' && <Alert type="info" showIcon title={p.rulesFallback} />}

        <Card size="small" styles={{ body: { paddingBlock: 0 } }}>
          <div className="setting-rows">
            <SettingRow title={p.thresholds} desc={p.thresholdsDesc}>
              <Flex vertical gap={4}>
                <Space wrap size={[16, 8]}>
                  {(['suspicious', 'dangerous'] as const).map((key) => (
                    <Space key={key} size={8} wrap>
                      <Typography.Text>{p[key]}</Typography.Text>
                      <InputNumber
                        min={1}
                        max={100}
                        precision={0}
                        value={thresholds[key]}
                        status={key === 'dangerous' && thresholdError ? 'error' : undefined}
                        onChange={(v) => setThreshold(key, v)}
                        style={{ width: 88 }}
                      />
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {p.defaultValue(d.thresholds[key])}
                      </Typography.Text>
                    </Space>
                  ))}
                </Space>
                {thresholdError && <Typography.Text type="danger">{p.thresholdOrder}</Typography.Text>}
              </Flex>
            </SettingRow>
          </div>
        </Card>

        <Card
          size="small"
          title={p.weights}
          extra={
            <Button size="small" type="link" disabled={!customized} onClick={() => setDraft({ thresholds: null, weights: {} })}>
              {p.resetAll}
            </Button>
          }
          styles={{ body: { paddingBlock: 4 } }}
        >
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '8px 0 4px' }}>
            {p.weightsDesc}
          </Typography.Paragraph>
          {groupSignals(d.signals).map(([group, codes]) => (
            <section key={group} className="signal-group">
              <div className="signal-group-title">{p.groups[group]}</div>
              {codes.map((code) => {
                const value = draft.weights[code];
                const credential = d.credentialWeights[code];
                return (
                  <div key={code} className="signal-row">
                    <div style={{ minWidth: 0 }}>
                      <Space size={6} wrap>
                        <span>{t.security.signalNames[code]}</span>
                        {weak.has(code) && (
                          <Tooltip title={p.weakTip}>
                            <Tag style={{ marginInlineEnd: 0 }}>{p.weak}</Tag>
                          </Tooltip>
                        )}
                        {value === 0 && <Tag color="default">{p.off}</Tag>}
                      </Space>
                      {credential != null && value == null && <div className="signal-note">{p.credentialWeight(credential)}</div>}
                    </div>
                    <Typography.Text type="secondary" className="signal-default">
                      {p.defaultValue(d.weights[code])}
                    </Typography.Text>
                    <InputNumber
                      min={0}
                      max={100}
                      precision={0}
                      value={value ?? null}
                      placeholder={String(d.weights[code])}
                      onChange={(v) => setWeight(code, v)}
                      style={{ width: 80 }}
                    />
                  </div>
                );
              })}
            </section>
          ))}
        </Card>
      </Flex>
    </SettingsPage>
  );
}
