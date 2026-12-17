import {
  ApiOutlined,
  BellOutlined,
  BgColorsOutlined,
  CodeOutlined,
  ControlOutlined,
  FileSearchOutlined,
  GlobalOutlined,
  HistoryOutlined,
  InfoCircleOutlined,
  KeyOutlined,
  LineChartOutlined,
  LogoutOutlined,
  MailOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SafetyOutlined,
  SecurityScanOutlined,
  TagOutlined,
  ThunderboltOutlined,
  TranslationOutlined,
  UnorderedListOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import { App as AntApp, Avatar, Button, Flex, Typography } from 'antd';
import { useState, type ReactNode } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { api, type CurrentUser } from '../api';
import { AccountSettingsModal } from '../components/AccountSettings';
import { useAccounts } from '../hooks/data';
import { useNewRelease } from '../hooks/updates';
import { t } from '../i18n';
import { colorFor } from '../lib/format';
import { useIsMobile } from '../lib/responsive';

type HubItem = {
  to: string;
  icon: ReactNode;
  label: string;
  badge?: string | number;
  dot?: boolean;
};

/** 手机端「管理」聚合页：把账号、外观、AI、安全、通知与系统入口收拢在一屏，告别来回拉抽屉 */
export function MobileHubPage({ username }: { username: string }) {
  const mobile = useIsMobile();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { message } = AntApp.useApp();
  const accounts = useAccounts();
  const newRelease = useNewRelease();
  const [settingsOpen, setSettingsOpen] = useState(false);

  if (!mobile) return <Navigate to="/settings/accounts" replace />;

  const accountCount = accounts.data?.length ?? 0;
  const hasAccountError = Boolean(accounts.data?.some((a) => a.status === 'error'));

  const logout = async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch (e) {
      message.error((e as Error).message);
      return;
    }
    qc.setQueryData<{ needsSetup: boolean; user: CurrentUser | null }>(['auth'], { needsSetup: false, user: null });
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
  };

  const groups: Array<{ key: string; title: string; items: HubItem[] }> = [
    {
      key: 'accounts',
      title: t.layout.manageGroups.accounts,
      items: [
        { to: '/settings/accounts', icon: <MailOutlined />, label: t.layout.settings.accounts, badge: accountCount || undefined, dot: hasAccountError },
        { to: '/settings/appearance', icon: <BgColorsOutlined />, label: t.layout.settings.appearance },
        { to: '/settings/language', icon: <TranslationOutlined />, label: t.layout.settings.language },
        { to: '/settings/oauth', icon: <SafetyCertificateOutlined />, label: t.layout.settings.oauthApps },
        { to: '/settings/proxies', icon: <GlobalOutlined />, label: t.layout.settings.proxies },
      ],
    },
    {
      key: 'ai',
      title: t.layout.manageGroups.ai,
      items: [
        { to: '/ai/models', icon: <RobotOutlined />, label: t.layout.ai.models },
        { to: '/ai/analysis', icon: <FileSearchOutlined />, label: t.layout.ai.mailAnalysis },
        { to: '/ai/labels', icon: <TagOutlined />, label: t.layout.ai.labels },
        { to: '/ai/rules', icon: <ThunderboltOutlined />, label: t.layout.ai.rules },
        { to: '/ai/prompts', icon: <CodeOutlined />, label: t.layout.ai.prompts },
        { to: '/ai/requests', icon: <UnorderedListOutlined />, label: t.layout.ai.requests },
        { to: '/ai/stats', icon: <LineChartOutlined />, label: t.layout.ai.stats },
      ],
    },
    {
      key: 'system',
      title: t.layout.manageGroups.system,
      items: [
        { to: '/security', icon: <SafetyOutlined />, label: t.layout.sections.security },
        { to: '/notify/channels', icon: <BellOutlined />, label: t.layout.notify.channels },
        { to: '/settings/mcp', icon: <ApiOutlined />, label: t.layout.settings.mcp },
        { to: '/settings/api', icon: <KeyOutlined />, label: t.layout.settings.apiKey },
        { to: '/settings/mcp-oauth', icon: <ControlOutlined />, label: t.layout.settings.oauthSettings },
        { to: '/audit', icon: <SecurityScanOutlined />, label: t.layout.sections.audit },
        { to: '/settings/about', icon: <InfoCircleOutlined />, label: t.layout.settings.about },
        { to: '/settings/changelog', icon: <HistoryOutlined />, label: t.layout.settings.changelog, dot: Boolean(newRelease) },
      ],
    },
  ];

  return (
    <div className="mobile-hub-page">
      <div className="mobile-hub-user">
        <Flex align="center" gap={12}>
          <Avatar size={42} style={{ background: colorFor(username), flex: 'none' }}>
            {username.slice(0, 1).toUpperCase()}
          </Avatar>
          <div style={{ minWidth: 0, flex: 1 }}>
            <Typography.Text strong style={{ fontSize: 16, display: 'block' }} ellipsis>
              {username}
            </Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {t.layout.admin(username)}
            </Typography.Text>
          </div>
        </Flex>
        <Flex gap={8} style={{ marginTop: 12 }}>
          <Button size="small" icon={<UserOutlined />} onClick={() => setSettingsOpen(true)} style={{ flex: 1 }}>
            {t.layout.accountSettings}
          </Button>
          <Button size="small" danger icon={<LogoutOutlined />} onClick={() => void logout()} style={{ flex: 1 }}>
            {t.layout.logout}
          </Button>
        </Flex>
      </div>

      {groups.map((g) => (
        <section key={g.key} className="mobile-hub-section">
          <div className="mobile-hub-section-title">{g.title}</div>
          <div className="mobile-hub-grid">
            {g.items.map((item) => (
              <button key={item.to} type="button" className="mobile-hub-tile" onClick={() => navigate(item.to)}>
                <span className="mobile-hub-tile-icon">{item.icon}</span>
                <span className="mobile-hub-tile-label">{item.label}</span>
                {item.badge !== undefined && <span className="mobile-hub-tile-badge">{item.badge}</span>}
                {item.dot && <span className="mobile-hub-tile-dot" aria-hidden="true" />}
              </button>
            ))}
          </div>
        </section>
      ))}

      <AccountSettingsModal open={settingsOpen} username={username} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}
