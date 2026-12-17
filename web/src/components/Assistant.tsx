import { Alert, Flex, Spin } from 'antd';
import { Component, lazy, Suspense, type ReactNode } from 'react';
import { t } from '../i18n';

// 对话面板依赖 Ant Design X 和 Markdown 渲染，体积较大，打开助手页时再加载
const AssistantPanel = lazy(() => import('./AssistantPanel'));

/** 助手面板出错时只影响它自己，不让整个页面白屏 */
class PanelBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <Flex flex={1} align="center" justify="center" style={{ height: '100%', padding: 24 }}>
        <Alert
          type="error"
          showIcon
          closable={{ onClose: () => this.setState({ error: null }) }}
          title={t.assistant.panelError}
          description={this.state.error.message}
          style={{ maxWidth: 420, width: '100%' }}
        />
      </Flex>
    );
  }
}

/** 打开前预加载对话面板（悬停在入口上时调用） */
export const preloadAssistant = () => void import('./AssistantPanel');

export type AssistantProps = {
  username: string;
};

/** 独立助手页面：由 /assistant 路由渲染 */
export function Assistant({ username }: AssistantProps) {
  return (
    <PanelBoundary>
      <Suspense
        fallback={
          <Flex flex={1} align="center" justify="center" style={{ height: '100%' }}>
            <Spin />
          </Flex>
        }
      >
        <AssistantPanel username={username} />
      </Suspense>
    </PanelBoundary>
  );
}
