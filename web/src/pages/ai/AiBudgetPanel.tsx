import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Card, Flex, Form, InputNumber, Modal, Progress, Skeleton, Tag, Typography, theme } from 'antd';
import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '../../api';
import { intlLocale, t } from '../../i18n';

const periods = ['daily', 'monthly'] as const;
type Period = (typeof periods)[number];
type BudgetConfig = Record<Period, number | null> & { warningPercent: number };
type Usage = { spent: number; remaining: number | null; resetAt: string; missing: number; warning: boolean; reached: boolean };
type Budget = Record<Period, Usage> & { config: BudgetConfig; timeZone: string; paused: boolean };
const path = '/api/admin/ai/budget';

function useAiBudget() {
  return useQuery({
    queryKey: ['ai-budget'],
    queryFn: () => api<Budget>(path),
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });
}

export function AnalysisBudgetWarning() {
  const { data } = useAiBudget();
  const b = t.aiUsage.budget;
  return data?.paused ? (
    <Alert type="warning" showIcon title={b.paused} description={b.resume} action={<Link to="/ai/stats">{b.details}</Link>} style={{ marginBottom: 16 }} />
  ) : null;
}

function BudgetEditor({ initial, close }: { initial: BudgetConfig; close: () => void }) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<BudgetConfig>();
  const [saving, setSaving] = useState(false);
  const b = t.aiUsage.budget;
  const save = async (values: BudgetConfig) => {
    setSaving(true);
    try {
      const body = { ...values, daily: values.daily ?? null, monthly: values.monthly ?? null };
      const next = await api<Budget>(path, { method: 'PUT', body });
      await qc.cancelQueries({ queryKey: ['ai-budget'] });
      qc.setQueryData(['ai-budget'], next);
      message.success(t.common.saved);
      close();
    } catch (err) {
      message.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal open title={b.edit} onCancel={close} onOk={() => form.submit()} okText={t.common.save} confirmLoading={saving}>
      <Typography.Paragraph type="secondary">{b.hint}</Typography.Paragraph>
      <Form layout="vertical" form={form} initialValues={initial} onFinish={save} requiredMark={false}>
        {periods.map((period) => (
          <Form.Item key={period} name={period} label={b[period]} rules={[{ type: 'number', min: 0.01, max: 1_000_000, message: b.range }]}>
            <InputNumber prefix="$" placeholder={b.limit} controls={false} style={{ width: '100%' }} />
          </Form.Item>
        ))}
        <Form.Item name="warningPercent" label={b.warning} rules={[{ required: true, type: 'integer', min: 1, max: 99, message: b.percent }]}>
          <InputNumber suffix="%" style={{ width: '100%' }} />
        </Form.Item>
      </Form>
      <Typography.Text type="secondary">{b.note}</Typography.Text>
    </Modal>
  );
}

export function AiBudgetPanel() {
  const { data, error } = useAiBudget();
  const [editing, setEditing] = useState(false);
  const { token } = theme.useToken();
  const b = t.aiUsage.budget;
  if (error) return <Alert style={{ marginBottom: 16 }} type="error" showIcon title={error.message} />;
  if (!data) return <Skeleton active paragraph={{ rows: 1 }} />;
  const active = periods.filter((period) => data.config[period] !== null);
  const money = new Intl.NumberFormat(intlLocale(), { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
  const date = new Intl.DateTimeFormat(intlLocale(), { timeZone: data.timeZone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return (
    <Card
      size="small"
      style={{ marginBottom: 20 }}
      title={b.title}
      extra={
        <Button size="small" onClick={() => setEditing(true)}>
          {b.edit}
        </Button>
      }
    >
      {editing && <BudgetEditor initial={data.config} close={() => setEditing(false)} />}
      {!active.length ? (
        <Typography.Text type="secondary">{b.off}</Typography.Text>
      ) : (
        <Flex vertical gap={12}>
          {data.paused && <Alert type="warning" showIcon title={b.paused} description={b.resume} />}
          <Flex gap={24} wrap>
            {active.map((period) => {
              const u = data[period];
              const max = data.config[period]!;
              return (
                <Flex vertical gap={4} key={period} style={{ flex: '1 1 280px', minWidth: 0, fontVariantNumeric: 'tabular-nums' }}>
                  <Flex align="center" justify="space-between" wrap gap={4}>
                    <Typography.Text strong>{b[period]}</Typography.Text>
                    {u.reached ? <Tag color="error">{b.reached}</Tag> : u.warning ? <Tag color="warning">{b.near}</Tag> : null}
                  </Flex>
                  <Flex justify="space-between" wrap gap={4}>
                    <Typography.Text>{b.spent(money.format(u.spent), money.format(max))}</Typography.Text>
                    <Typography.Text type="secondary">{b.left(money.format(u.remaining!))}</Typography.Text>
                  </Flex>
                  <Progress
                    percent={Math.min(100, (u.spent / max) * 100)}
                    showInfo={false}
                    size="small"
                    strokeColor={u.reached ? token.colorError : u.warning ? token.colorWarning : token.colorPrimary}
                  />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {b.resets(date.format(new Date(u.resetAt)))} · {data.timeZone}
                  </Typography.Text>
                  {u.missing > 0 && <Typography.Text type="warning">{b.missing(u.missing)}</Typography.Text>}
                </Flex>
              );
            })}
          </Flex>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {b.warnAt(data.config.warningPercent)} · {b.note}
          </Typography.Text>
        </Flex>
      )}
    </Card>
  );
}
