import { Flex, Typography } from 'antd';
import type { ReactNode } from 'react';

/**
 * 设置类页面的外壳：标题 + 说明 + 右上角操作固定在顶部，只有下面的内容区滚动。
 * fill：内容区改为 flex 列、自身不滚动，交给里面的 TableFill 撑满剩余高度（表头固定、表体滚动）
 */
export function SettingsPage({
  title,
  description,
  extra,
  fill,
  children,
}: {
  title: string;
  description?: ReactNode;
  extra?: ReactNode;
  fill?: boolean;
  children: ReactNode;
}) {
  return (
    <Flex vertical className={`settings-page${fill ? ' is-fill' : ''}`}>
      <Flex align="center" justify="space-between" gap={16} wrap className="settings-page-head">
        <div className="settings-page-title">
          <Typography.Title level={4} style={{ margin: 0 }}>
            {title}
          </Typography.Title>
          {description && <Typography.Text type="secondary">{description}</Typography.Text>}
        </div>
        {extra && <div className="settings-page-extra">{extra}</div>}
      </Flex>
      <div className="settings-page-body">{children}</div>
    </Flex>
  );
}

/** 设置行：左边标题和说明，右边控件；窄屏上下排。放在 className="setting-rows" 的容器里 */
export function SettingRow({ title, desc, children }: { title: ReactNode; desc?: ReactNode; children: ReactNode }) {
  return (
    <div className="setting-row">
      <div>
        <Typography.Text strong>{title}</Typography.Text>
        {desc && (
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '2px 0 0' }}>
            {desc}
          </Typography.Paragraph>
        )}
      </div>
      <div style={{ minWidth: 0 }}>{children}</div>
    </div>
  );
}
