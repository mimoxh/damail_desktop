import { Alert, Button } from 'antd';
import { Component, type ReactNode } from 'react';
import { t } from '../i18n';

/** 按需加载的部分加载失败（断网、部署后旧文件没了）时只提示这一块，不让整个页面白屏 */
export class LoadBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Alert
        type="error"
        showIcon
        title={t.common.loadFailed}
        action={
          <Button size="small" onClick={() => location.reload()}>
            {t.common.reload}
          </Button>
        }
        style={{ margin: 24 }}
      />
    );
  }
}
