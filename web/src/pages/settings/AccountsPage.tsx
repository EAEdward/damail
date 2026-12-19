import { DeleteOutlined, EditOutlined, FolderOutlined, KeyOutlined, PlusOutlined, ScanOutlined, SignatureOutlined, SyncOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Drawer, Empty, Flex, Popconfirm, Skeleton, Space, Switch, Table, Tag, Tooltip, Typography } from 'antd';
import { useEffect, useState } from 'react';
import { SenderAvatar } from '../../components/SenderAvatar';
import { SignatureModal } from '../../components/SignatureModal';
import { AccountOrderButton } from '../../components/AccountOrderButton';
import { useSearchParams } from 'react-router';
import { api, type Account, type AccountSummary, type Folder } from '../../api';
import { useAccounts, useFolders } from '../../hooks/data';
import { accountIconDomain, colorFor, folderLabel, fromNow, sortFolders } from '../../lib/format';
import { useIsMobile } from '../../lib/responsive';
import { AccountForm, minutes, useSyncDefaults } from './AccountForm';
import { oauthProviderOf, startOAuth, useOAuthChannel } from './OAuth';
import { TableFill } from '../../components/TableFill';
import { t } from '../../i18n';

const STATUS_COLOR: Record<AccountSummary['status'], string> = {
  idle: 'success',
  syncing: 'processing',
  connecting: 'warning',
  error: 'error',
  disabled: 'default',
};

// 窄列的表头不折行
const noWrap = () => ({ style: { whiteSpace: 'nowrap' as const } });

function FoldersDrawer({ account, onClose }: { account: Account | null; onClose: () => void }) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const folders = useFolders();
  const list = sortFolders((folders.data ?? []).filter((f) => f.accountId === account?.id));

  const toggle = async (f: Folder, syncEnabled: boolean) => {
    try {
      await api(`/api/admin/folders/${f.id}`, { method: 'PATCH', body: { syncEnabled } });
      await qc.invalidateQueries({ queryKey: ['folders'] });
    } catch (e) {
      message.error((e as Error).message);
    }
  };

  return (
    <Drawer open={!!account} onClose={onClose} title={t.accounts.foldersTitle(account?.email ?? '')} size={480}>
      <Typography.Paragraph type="secondary">{t.accounts.foldersHint}</Typography.Paragraph>
      <Table<Folder>
        rowKey="id"
        bordered
        size="small"
        pagination={false}
        dataSource={list}
        columns={[
          { title: t.accounts.folder, render: (_, f) => folderLabel(f), ellipsis: true },
          { title: t.accounts.messageCount, dataIndex: 'totalCount', width: 80 },
          {
            title: t.accounts.sync,
            width: 70,
            render: (_, f) => <Switch size="small" checked={f.syncEnabled} onChange={(v) => toggle(f, v)} />,
          },
        ]}
      />
    </Drawer>
  );
}

export function AccountsPage() {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const mobile = useIsMobile();
  const [params, setParams] = useSearchParams();
  const summaries = useAccounts();
  const accounts = useQuery({ queryKey: ['admin-accounts'], queryFn: () => api<Account[]>('/api/admin/accounts') });
  const defaultPoll = useSyncDefaults().data?.pollIntervalSec;
  const [editing, setEditing] = useState<Account | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [foldersOf, setFoldersOf] = useState<Account | null>(null);
  const [signatureOf, setSignatureOf] = useState<Account | null>(null);
  const [scanningAll, setScanningAll] = useState(false);

  const scanAllAliases = async () => {
    if (scanningAll) return;
    setScanningAll(true);
    try {
      const res = await api<{ totalAdded: number; totalDiscovered: number }>('/api/admin/accounts/scan-aliases', {
        method: 'POST',
        body: { apply: true },
      });
      message.success(t.accounts.scanAllDone(res.totalAdded, res.totalDiscovered));
      await qc.invalidateQueries({ queryKey: ['accounts'] });
      await qc.invalidateQueries({ queryKey: ['admin-accounts'] });
      await qc.invalidateQueries({ queryKey: ['folders'] });
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setScanningAll(false);
    }
  };

  // 授权在新标签页完成，结果页把结果传回来（详情已在结果页显示，这里只提示一下）
  useOAuthChannel({
    onResult: (r) => {
      if (!r.ok) return void message.error(t.accounts.authFailed(r.error));
      message.success(t.accounts.connected(r.email));
      setFormOpen(false);
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      void qc.invalidateQueries({ queryKey: ['admin-accounts'] });
    },
  });

  useEffect(() => {
    if (params.get('add')) {
      setEditing(null);
      setFormOpen(true);
      setParams({}, { replace: true });
    }
  }, [params, setParams]);

  // 状态以 /v1/accounts 为准（SSE 会刷新它）
  const statusOf = (id: number) => summaries.data?.find((s) => s.id === id);

  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['accounts'] }), qc.invalidateQueries({ queryKey: ['admin-accounts'] })]);

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) message.success(ok);
      await refresh();
    } catch (e) {
      message.error((e as Error).message);
    }
  };

  const renderStatus = (a: Account) => {
    const s = statusOf(a.id);
    const status = s?.status ?? a.status;
    const tag = (
      <Tag color={STATUS_COLOR[status]} icon={s?.status === 'syncing' ? <SyncOutlined spin /> : undefined}>
        {t.layout.accountStatus[status]}
      </Tag>
    );
    const err = s?.lastError ?? a.lastError;
    return err ? <Tooltip title={err}>{tag}</Tooltip> : tag;
  };

  const renderActions = (a: Account) => (
    <Space size={0}>
      <Tooltip title={t.accounts.syncNow}>
        <Button
          type="text"
          icon={<SyncOutlined />}
          disabled={!a.enabled}
          onClick={() => run(() => api(`/api/admin/accounts/${a.id}/sync`, { method: 'POST' }), t.accounts.syncStarted)}
        />
      </Tooltip>
      {a.authType === 'oauth2' && (
        <Tooltip title={t.accounts.reauthorize}>
          <Button type="text" icon={<KeyOutlined />} onClick={() => startOAuth(oauthProviderOf(a), a.id)} aria-label={t.accounts.reauthorize} />
        </Tooltip>
      )}
      <Tooltip title={t.accounts.syncFolders}>
        <Button type="text" icon={<FolderOutlined />} onClick={() => setFoldersOf(a)} />
      </Tooltip>
      <Tooltip title={a.signatureHtml ? t.compose.editSignature : t.compose.addSignature}>
        <Button
          type="text"
          icon={<SignatureOutlined />}
          aria-label={a.signatureHtml ? t.compose.editSignature : t.compose.addSignature}
          onClick={() => setSignatureOf(a)}
        />
      </Tooltip>
      <Tooltip title={t.common.edit}>
        <Button
          type="text"
          icon={<EditOutlined />}
          onClick={() => {
            setEditing(a);
            setFormOpen(true);
          }}
        />
      </Tooltip>
      <Popconfirm
        title={t.accounts.deleteTitle}
        description={t.accounts.deleteDesc}
        okText={t.common.delete}
        okButtonProps={{ danger: true }}
        onConfirm={() => run(() => api(`/api/admin/accounts/${a.id}`, { method: 'DELETE' }), t.common.deleted)}
      >
        <Button type="text" danger icon={<DeleteOutlined />} />
      </Popconfirm>
    </Space>
  );

  return (
    <div style={{ padding: 24, height: '100%', overflow: 'auto', boxSizing: 'border-box', display: 'flex', flexDirection: 'column' }}>
      <Flex align="center" justify="space-between" style={{ marginBottom: 16 }} gap={16} wrap>
        <div>
          <Typography.Title level={4} style={{ margin: 0 }}>
            {t.accounts.title}
          </Typography.Title>
          <Typography.Text type="secondary">{t.accounts.desc}</Typography.Text>
        </div>
        <Space size={8} wrap>
          <AccountOrderButton accounts={accounts.data ?? []} />
          <Button icon={<ScanOutlined />} loading={scanningAll} onClick={() => void scanAllAliases()}>
            {t.accounts.scanAllAliases}
          </Button>
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => {
              setEditing(null);
              setFormOpen(true);
            }}
          >
            {t.accounts.add}
          </Button>
        </Space>
      </Flex>
      {mobile ? (
        <div className="mobile-card-list" style={{ flex: 1, overflow: 'auto' }}>
          {accounts.isPending ? (
            <Skeleton active />
          ) : !accounts.data?.length ? (
            <Empty description={t.mail.noAccounts} style={{ marginTop: 32 }} />
          ) : (
            accounts.data.map((a) => {
              const s = statusOf(a.id);
              const err = s?.lastError ?? a.lastError;
              const summaryLike = s ?? ({ id: a.id, email: a.email } as AccountSummary);
              return (
                <div key={a.id} className="mobile-item-card">
                  <Flex align="center" gap={10}>
                    <SenderAvatar
                      address={a.email}
                      name={a.name}
                      size={34}
                      iconDomain={accountIconDomain(summaryLike)}
                      color={a.color ?? colorFor(a.id)}
                      text={a.name.trim().slice(0, 1).toUpperCase()}
                    />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <Flex align="center" gap={6}>
                        <Typography.Text strong ellipsis>
                          {a.name}
                        </Typography.Text>
                        {a.authType === 'oauth2' && (
                          <Tag color="blue" style={{ marginInlineEnd: 0, fontSize: 11 }}>
                            OAuth
                          </Tag>
                        )}
                      </Flex>
                      <Typography.Text type="secondary" ellipsis style={{ display: 'block', fontSize: 12 }}>
                        {a.email}
                      </Typography.Text>
                    </div>
                    <Switch size="small" checked={a.enabled} onChange={(enabled) => run(() => api(`/api/admin/accounts/${a.id}`, { method: 'PATCH', body: { enabled } }))} />
                  </Flex>
                  <Flex align="center" gap={8} wrap style={{ marginTop: 8 }}>
                    {renderStatus(a)}
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {s?.messageCount ?? '—'} · {fromNow(s?.lastSyncAt ?? a.lastSyncAt)}
                    </Typography.Text>
                  </Flex>
                  {err && (
                    <Typography.Text type="danger" style={{ display: 'block', fontSize: 12, marginTop: 6 }}>
                      {err}
                    </Typography.Text>
                  )}
                  <div className="mobile-item-card-actions">{renderActions(a)}</div>
                </div>
              );
            })
          )}
        </div>
      ) : (
      <TableFill>
        {(y) => (
          <Table<Account>
            rowKey="id"
            bordered
            loading={accounts.isPending}
            dataSource={accounts.data}
            pagination={false}
            scroll={{ x: 1028, y }}
            columns={[
              {
                title: t.accounts.account,
                minWidth: 170,
                render: (_, a) => (
                  <Flex vertical>
                    <Typography.Text strong>{a.name}</Typography.Text>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {a.email}
                      {a.authType === 'oauth2' && (
                        <Tag color="blue" style={{ marginInlineStart: 6, fontSize: 11 }}>
                          OAuth
                        </Tag>
                      )}
                      {a.aliases?.length > 0 && (
                        <Tooltip
                          title={
                            <span style={{ whiteSpace: 'pre-line' }}>
                              {a.aliases
                                .map((x) => {
                                  const base = x.name ? `${x.name} <${x.email}>` : x.email;
                                  const tag = x.kind ? ` [${t.accountForm.aliasKinds[x.kind]}]` : '';
                                  return `${base}${tag}`;
                                })
                                .join('\n')}
                            </span>
                          }
                        >
                          <Tag style={{ marginInlineStart: 6, fontSize: 11 }}>{t.accounts.aliasCount(a.aliases.length)}</Tag>
                        </Tooltip>
                      )}
                    </Typography.Text>
                  </Flex>
                ),
              },
              {
                title: t.accounts.server,
                dataIndex: 'imapHost',
                width: 180,
                render: (h, a) =>
                  a.protocol === 'cloudmail' ? 'CloudMail Worker API' : a.protocol === 'graph' ? 'Microsoft Graph API' : `${h}:${a.imapPort}`,
                ellipsis: true,
                responsive: ['lg'],
              },
              {
                title: t.accounts.status,
                width: 100,
                render: (_, a) => renderStatus(a),
              },
              { title: t.accounts.messageCount, width: 90, onHeaderCell: noWrap, render: (_, a) => statusOf(a.id)?.messageCount ?? '—' },
              { title: t.accounts.lastSync, width: 110, onHeaderCell: noWrap, render: (_, a) => fromNow(statusOf(a.id)?.lastSyncAt ?? a.lastSyncAt) },
              {
                title: t.accounts.pollInterval,
                width: 100,
                render: (_, a) => {
                  // 没单独设置就用服务器默认值；收件箱实时推送（Graph 每分钟检查），这个间隔管其他文件夹
                  const sec = a.pollIntervalSec ?? defaultPoll;
                  if (!sec) return '—';
                  return (
                    <Tooltip
                      title={
                        a.protocol === 'cloudmail'
                          ? t.accountForm.pollTipCloudmail
                          : a.protocol === 'graph'
                            ? t.accountForm.pollTipGraph
                            : t.accountForm.pollTip
                      }
                    >
                      <Flex vertical>
                        <span>{minutes(sec)}</span>
                        {!a.pollIntervalSec && (
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {t.accounts.pollDefault}
                          </Typography.Text>
                        )}
                      </Flex>
                    </Tooltip>
                  );
                },
              },
              {
                title: t.accounts.enabled,
                width: 70,
                render: (_, a) => (
                  <Switch
                    size="small"
                    checked={a.enabled}
                    onChange={(enabled) => run(() => api(`/api/admin/accounts/${a.id}`, { method: 'PATCH', body: { enabled } }))}
                  />
                ),
              },
              {
                title: t.accounts.actions,
                // OAuth 邮箱多一个「重新授权」，6 个按钮
                width: 208,
                fixed: 'end',
                render: (_, a) => renderActions(a),
              },
            ]}
          />
        )}
      </TableFill>
      )}
      <AccountForm open={formOpen} account={editing} onClose={() => setFormOpen(false)} />
      <FoldersDrawer account={foldersOf} onClose={() => setFoldersOf(null)} />
      <SignatureModal account={signatureOf} open={!!signatureOf} onClose={() => setSignatureOf(null)} />
    </div>
  );
}
