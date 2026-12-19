import { CloseOutlined, DownOutlined, EditOutlined, InboxOutlined, ScanOutlined, SearchOutlined, SyncOutlined } from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import { App, Button, Drawer, Empty, Flex, Grid, Input, Popover, Segmented, Splitter, Tag, Typography, theme } from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { api, type AliasKind, type CurrentUser, type MailLayout } from '../api';
import { AiSearchResults } from '../components/AiSearchResults';
import { useCompose } from '../components/Compose';
import { CATEGORY_META } from '../components/Insight';
import { labelHasName, labelName as nameOf } from '../components/Labels';
import { SearchBox, SearchConditions, searchLang } from '../components/SearchBox';
import { SenderAvatar } from '../components/SenderAvatar';
import { ThreadList } from '../components/ThreadList';
import { ThreadView } from '../components/ThreadView';
import { useAccounts, useFolders, useLabels, useStats } from '../hooks/data';
import { defaultSenderId } from '../lib/accountOrder';
import { mailSelection, selectMail } from '../lib/mailLayout';
import { t, useLocale } from '../i18n';
import { accountAddresses, accountIconDomain, colorFor, folderLabel, shortAliasLabel, sortFolders } from '../lib/format';
import { useIsMobile } from '../lib/responsive';
import { categoryOfQuery, categoryQuery, labelOfQuery, labelQuery, localizeQuery, normalizeQuery, toOfQuery } from '../lib/search';

const QUICK_VIEWS = ['inbox', 'unread', 'important', 'waiting', 'starred', 'sent'] as const;
const SHEET_CATEGORIES = ['finance', 'shipping', 'verification', 'work', 'personal', 'social', 'notification', 'marketing'] as const;
const ALIAS_GROUP_ORDER: AliasKind[] = ['alias', 'domain', 'plus', 'relay', 'disposable'];
const MAX_INLINE_ALIASES = 6;

export function MailPage({ user }: { user: CurrentUser }) {
  const { token } = theme.useToken();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [saving, setSaving] = useState(false);
  const focus = useRef<{ threadId: string; messageId: number } | null>(null);
  // 窄屏（< 992px）改为单栏：列表和详情二选一；手机（< 768px）使用底部抽屉切邮箱 + 可收起搜索栏
  const narrow = !Grid.useBreakpoint().lg;
  const mobile = useIsMobile();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const compose = useCompose();
  const accounts = useAccounts();
  const folders = useFolders();
  const labels = useLabels();
  const stats = useStats();
  const q = params.get('q') ?? '';
  // AI 搜索：自然语言描述，由模型理解后筛选
  const aiMode = params.get('ai') === '1' && Boolean(q);
  const lang = searchLang(useLocale());

  const view = params.get('view') ?? 'inbox';
  const accountId = params.get('account');
  const folderId = params.get('folder');
  const aliasParam = !aiMode ? (params.get('alias')?.trim() || null) : null;
  const threadOnly = aiMode || (view === 'waiting' && !accountId && !folderId && !aliasParam && !q);
  const { layout, threadId, messageId, selected } = mailSelection(params, user.mailLayout ?? 'thread', threadOnly);
  const hideTop = Boolean(mobile && threadId);
  const unreadOnly = params.get('filter') === 'unread';

  const [sheetOpen, setSheetOpen] = useState(false);
  const [moreAliasesOpen, setMoreAliasesOpen] = useState(false);
  const [aliasSearch, setAliasSearch] = useState('');
  const [scanningAccountAliases, setScanningAccountAliases] = useState(false);
  const aliasFilter = aliasParam ?? (accountId && !aiMode ? toOfQuery(q) : null);
  const [searchOpen, setSearchOpen] = useState(Boolean(q) && !(!aliasParam && accountId && !aiMode && Boolean(toOfQuery(q))));
  useEffect(() => {
    if (q && !(!aliasParam && accountId && !aiMode && Boolean(toOfQuery(q)))) setSearchOpen(true);
  }, [q, aliasParam, accountId, aiMode]);

  const folder = folderId ? folders.data?.find((x) => String(x.id) === folderId) : undefined;
  const inTrash = folder?.specialUse === '\\Trash';
  // 某个邮箱的垃圾邮件文件夹，或所有邮箱的垃圾邮件视图：列表上的「归档」换成「移回收件箱」
  const inJunk = folder ? folder.specialUse === '\\Junk' : !accountId && view === 'junk';
  // 全部邮箱视图：同一封邮件收到多个邮箱时列表里合成一条（和服务端 listThreads 的判断一致）
  const merged = layout === 'thread' && !accountId && !folderId && !aliasParam && !aiMode;

  const activeAccountId = folder ? folder.accountId : accountId ? Number(accountId) : null;
  const activeAccount = activeAccountId ? (accounts.data?.find((a) => a.id === activeAccountId) ?? null) : null;
  const matchedAliasAddr =
    activeAccount && aliasFilter
      ? accountAddresses(activeAccount).find((x) => x.toLowerCase() === aliasFilter.toLowerCase())
      : undefined;
  const enabledAccounts = useMemo(() => (accounts.data ?? []).filter((a) => a.enabled), [accounts.data]);
  const targetAccounts = activeAccountId ? (activeAccount?.enabled ? [activeAccount] : []) : enabledAccounts;
  const canSync = targetAccounts.length > 0;
  const startCompose = () =>
    compose({
      mode: 'new',
      accountId: activeAccountId ?? defaultSenderId(accounts.data),
      ...(matchedAliasAddr ? { fromAddress: matchedAliasAddr } : {}),
    });
  const [syncRequesting, setSyncRequesting] = useState(false);
  const syncing = syncRequesting || targetAccounts.some((a) => a.status === 'syncing');

  const triggerSync = async () => {
    if (!canSync || syncRequesting) return;
    setSyncRequesting(true);
    try {
      if (activeAccount) await api(`/api/admin/accounts/${activeAccount.id}/sync`, { method: 'POST' });
      else await api('/api/admin/accounts/sync', { method: 'POST' });
      message.success(t.threads.syncStarted);
      void qc.invalidateQueries({ queryKey: ['accounts'] });
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setSyncRequesting(false);
    }
  };

  let title = t.mail.views[view] ?? t.mail.mail;
  if (accountId) title = accounts.data?.find((a) => String(a.id) === accountId)?.name ?? t.mail.account;
  if (folder) {
    const acc = accounts.data?.find((a) => a.id === folder.accountId);
    title = `${acc?.name ?? ''} · ${folderLabel(folder)}`;
  }
  // 侧栏「分类」点进来的只有一个分类条件，标题直接写分类名
  const category = !aiMode && categoryOfQuery(q);
  const labelName = !aiMode && labelOfQuery(q);
  if (category) title = t.mail.categoryTitle(CATEGORY_META[category]?.label ?? category);
  else if (labelName) {
    // 链接里可能是另一种语言的名称，标题按当前语言显示
    const label = labels.data?.find((l) => labelHasName(l, labelName));
    title = t.mail.labelTitle(label ? nameOf(label) : labelName);
  } else if (aliasFilter) {
    const displayAlias = matchedAliasAddr ?? aliasFilter;
    const accName = activeAccount?.name ?? accounts.data?.find((a) => String(a.id) === accountId)?.name;
    if (folder) title = `${displayAlias} · ${folderLabel(folder)}`;
    else title = mobile || !accName ? `${displayAlias} · ${t.layout.mail.inbox}` : `${accName} · ${displayAlias}`;
  } else if (q) title = aiMode ? t.mail.aiSearchTitle(q) : t.mail.searchTitle(localizeQuery(q, lang));

  // 正在搜索时标题是「搜索：…」，窄屏占位符不再拿它拼「搜索搜索：…」
  const searching = Boolean(q) && !category && !labelName && (Boolean(aliasParam) || !aliasFilter);

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next);
  };

  const closeReader = () => setParams(selectMail(params));
  const changeLayout = async (next: MailLayout) => {
    if (saving || next === layout) return;
    // 从列表看完整会话，再切回来时仍然打开刚才读的那封。无选中行的外部链接回到列表。
    if (threadId) {
      if (messageId) focus.current = { threadId, messageId };
      const target = focus.current?.threadId === threadId ? focus.current.messageId : undefined;
      if (next === 'thread') setParams(selectMail(params, threadId));
      else if (target) setParams(selectMail(params, threadId, target));
      else closeReader();
    }
    if (next === user.mailLayout) return;
    const updatePreference = (mailLayout: MailLayout) => {
      qc.setQueryData<{ needsSetup: boolean; user: CurrentUser | null }>(['auth'], (old) =>
        old?.user?.id === user.id ? { ...old, user: { ...old.user, mailLayout } } : old,
      );
    };
    updatePreference(next);
    setSaving(true);
    try {
      await api('/api/auth/mail-layout', { method: 'PUT', body: { mailLayout: next } });
    } catch (e) {
      updatePreference(user.mailLayout);
      message.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const onSearch = (raw: string, ai = aiMode) => {
    // 普通搜索把中文写法换成英文语法；AI 搜索是自然语言，原样交给模型
    const value = ai ? raw.trim() : normalizeQuery(raw);
    const next = selectMail(params);
    if (value) next.set('q', value);
    else next.delete('q');
    if (ai && value) next.set('ai', '1');
    else next.delete('ai');
    setParams(next);
  };

  const goSheet = (url: string) => {
    setSheetOpen(false);
    navigate(url);
  };

  const selectAlias = (nextAlias: string | null) => {
    const next = selectMail(params);
    if (nextAlias) next.set('alias', nextAlias);
    else next.delete('alias');
    setParams(next);
  };

  const threadList = aiMode ? (
    <AiSearchResults q={q} selected={selected} onSelect={(id) => setParams(selectMail(params, id))} onPlain={() => onSearch(q, false)} />
  ) : (
    <ThreadList
      key={layout}
      layout={layout}
      view={view}
      accountId={accountId}
      folderId={folderId}
      alias={aliasParam}
      inTrash={inTrash}
      inJunk={inJunk}
      q={q}
      selected={selected}
      onSelect={(row) => {
        focus.current = { threadId: row.threadId, messageId: row.latestMessageId };
        setParams(selectMail(params, row.threadId, layout === 'list' ? row.latestMessageId : undefined));
      }}
      onRemoved={(ids) => selected && ids.includes(selected) && closeReader()}
      unreadOnly={unreadOnly}
      onUnreadOnly={(on) => setParam('filter', on ? 'unread' : null)}
    />
  );

  const reader = threadId && (
    <ThreadView
      key={`${threadId}:${messageId ?? ''}`}
      threadId={threadId}
      messageId={messageId}
      onResolveThread={(id) => {
        if (focus.current?.threadId === threadId) focus.current.threadId = id;
        setParams(selectMail(params, id, messageId), { replace: true });
      }}
      inTrash={inTrash}
      merged={merged}
      onBack={narrow ? closeReader : undefined}
      onDone={closeReader}
    />
  );

  if (accounts.data && accounts.data.length === 0) {
    return (
      <Flex align="center" justify="center" style={{ height: '100%' }}>
        <Empty description={t.mail.noAccounts}>
          <Button type="primary" onClick={() => navigate('/settings/accounts?add=1')}>
            {t.mail.addFirstAccount}
          </Button>
        </Empty>
      </Flex>
    );
  }

  const isInboxFolder = (f: { specialUse?: string | null; path: string }) => f.specialUse === '\\Inbox' || f.path.toUpperCase() === 'INBOX';
  const activeAccountFolders = activeAccount
    ? sortFolders((folders.data ?? []).filter((f) => f.accountId === activeAccount.id && f.syncEnabled && !isInboxFolder(f)))
    : [];
  const activeInboxFolders = activeAccount
    ? (folders.data ?? []).filter((f) => f.accountId === activeAccount.id && f.syncEnabled && isInboxFolder(f))
    : [];
  const activeAccountAddrs = activeAccount ? accountAddresses(activeAccount) : [];
  const prevAccountAddrsRef = useRef<{ accountId: number | null; addrs: string[] }>({ accountId: null, addrs: [] });
  useEffect(() => {
    const curId = activeAccount?.id ?? null;
    const curLower = activeAccountAddrs.map((a) => a.toLowerCase());
    const prev = prevAccountAddrsRef.current;
    if (curId !== null && prev.accountId === curId && aliasParam) {
      const target = aliasParam.toLowerCase();
      if (prev.addrs.includes(target) && !curLower.includes(target)) {
        const next = selectMail(params);
        next.delete('alias');
        setParams(next);
      }
    }
    prevAccountAddrsRef.current = { accountId: curId, addrs: curLower };
  }, [activeAccount?.id, activeAccountAddrs, aliasParam, params, setParams]);
  const showAliasBar = Boolean(activeAccount && activeAccountAddrs.length > 1 && !aiMode && !hideTop && !(narrow && reader));
  const aliasScopeUnreadless = Boolean(folder && ['\\Sent', '\\Drafts', '\\Junk', '\\Trash'].includes(folder.specialUse ?? ''));
  const allScopeCount = folder
    ? { total: folder.localCount, unread: folder.unreadCount }
    : { total: activeInboxFolders.reduce((s, f) => s + f.localCount, 0), unread: activeAccount?.inboxUnread ?? 0 };
  const aliasScopeCount = (addrLower: string) => {
    if (folder) return folder.aliasCounts?.[addrLower] ?? { total: 0, unread: 0 };
    return activeInboxFolders.reduce(
      (acc, f) => {
        const c = f.aliasCounts?.[addrLower];
        return { total: acc.total + (c?.total ?? 0), unread: acc.unread + (c?.unread ?? 0) };
      },
      { total: 0, unread: 0 },
    );
  };
  const inlineAliasAddrs = useMemo(() => {
    if (activeAccountAddrs.length <= MAX_INLINE_ALIASES) return activeAccountAddrs;
    const primary = activeAccountAddrs[0]!;
    const rest = activeAccountAddrs.slice(1).sort((a, b) => {
      const ca = aliasScopeCount(a.toLowerCase());
      const cb = aliasScopeCount(b.toLowerCase());
      if (cb.unread !== ca.unread) return cb.unread - ca.unread;
      if (cb.total !== ca.total) return cb.total - ca.total;
      return a.localeCompare(b);
    });
    const picked = [primary, ...rest.slice(0, MAX_INLINE_ALIASES - 1)];
    if (aliasParam) {
      const activeMatch = activeAccountAddrs.find((a) => a.toLowerCase() === aliasParam.toLowerCase());
      if (activeMatch && !picked.includes(activeMatch)) {
        picked[picked.length - 1] = activeMatch;
      }
    }
    return picked;
  }, [activeAccountAddrs, aliasParam, folder, activeInboxFolders]);
  const hiddenAliasCount = Math.max(0, activeAccountAddrs.length - inlineAliasAddrs.length);
  const aliasKindByEmail = useMemo(() => {
    const map = new Map<string, AliasKind>();
    for (const a of activeAccount?.aliases ?? []) {
      map.set(a.email.toLowerCase(), a.kind ?? 'alias');
    }
    return map;
  }, [activeAccount]);
  const scanActiveAccountAliases = async () => {
    if (!activeAccount || scanningAccountAliases) return;
    setScanningAccountAliases(true);
    try {
      const res = await api<{ added: Array<{ email: string }> }>(`/api/admin/accounts/${activeAccount.id}/scan-aliases`, {
        method: 'POST',
        body: { apply: true },
      });
      message.success(t.accountForm.scanApplied(res.added.length));
      await qc.invalidateQueries({ queryKey: ['accounts'] });
      await qc.invalidateQueries({ queryKey: ['admin-accounts'] });
      await qc.invalidateQueries({ queryKey: ['folders'] });
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setScanningAccountAliases(false);
    }
  };

  const totalUnread = (accounts.data ?? []).reduce((s, a) => s + a.inboxUnread, 0);
  const st = stats.data;
  const hasExtraFolders = (folders.data ?? []).some(
    (f) => f.syncEnabled && f.path.toUpperCase() !== 'INBOX' && !['\\Inbox', '\\Sent', '\\Drafts', '\\Trash', '\\Junk'].includes(f.specialUse ?? ''),
  );
  const hasJunk = (folders.data ?? []).some((f) => f.syncEnabled && f.specialUse === '\\Junk');
  const pinnedLabels = (labels.data ?? []).filter((l) => l.pinned);
  const hasErrorAccount = Boolean(accounts.data?.some((a) => a.status === 'error'));

  const sheetViews: Array<{ key: string; to: string; label: string; count?: number }> = [
    { key: 'inbox', to: '/mail', label: t.layout.mail.inbox, count: totalUnread },
    { key: 'important', to: '/mail?view=important', label: t.layout.mail.important, count: st?.importantUnread },
    { key: 'waiting', to: '/mail?view=waiting', label: t.layout.mail.waiting, count: st?.followUpsDue || st?.waitingTotal },
    { key: 'unread', to: '/mail?view=unread', label: t.layout.mail.unread, count: st?.unreadTotal },
    { key: 'starred', to: '/mail?view=starred', label: t.layout.mail.starred, count: st?.starredTotal },
    { key: 'sent', to: '/mail?view=sent', label: t.layout.mail.sent, count: st?.sentTotal },
    ...(hasExtraFolders ? [{ key: 'all', to: '/mail?view=all', label: t.layout.mail.all, count: st?.allTotal }] : []),
    ...(hasJunk ? [{ key: 'junk', to: '/mail?view=junk', label: t.layout.mail.junk, count: st?.junkTotal }] : []),
    { key: 'risky', to: '/mail?view=risky', label: t.layout.mail.risky, count: st?.riskyTotal },
  ];

  return (
    <Flex vertical style={{ height: '100%' }}>
      {/* 手机上打开会话时阅读区占满屏幕，顶栏让出来 */}
      {!hideTop && (
        <Flex
          align="center"
          gap={mobile ? 8 : 12}
          className="mail-topbar"
          style={{ padding: mobile ? '6px 8px 6px 10px' : '10px 16px', borderBottom: `1px solid ${token.colorSplit}`, flex: 'none' }}
        >
          {mobile ? (
            searchOpen || Boolean(q) ? (
              <>
                <SearchBox
                  q={q}
                  aiMode={aiMode}
                  narrow
                  placeholder={aiMode ? t.mail.aiPlaceholder : !searching ? t.mail.searchIn(title) : t.mail.searchAll}
                  onSearch={onSearch}
                />
                <Button
                  type="text"
                  onClick={() => {
                    if (q) onSearch('');
                    setSearchOpen(false);
                  }}
                  style={{ flex: 'none', paddingInline: 8 }}
                >
                  {t.common.cancel}
                </Button>
              </>
            ) : (
              <>
                <button type="button" className="mail-switcher-btn" onClick={() => setSheetOpen(true)} aria-label={t.layout.switchMailbox}>
                  {activeAccount ? (
                    <span className="mail-switcher-dot" style={{ background: activeAccount.color ?? colorFor(activeAccount.id) }} />
                  ) : (
                    <InboxOutlined className="mail-switcher-icon" />
                  )}
                  <span className="mail-switcher-title">{title}</span>
                  {hasErrorAccount && <span className="mail-switcher-err" aria-hidden="true" />}
                  <DownOutlined className="mail-switcher-caret" />
                </button>
                <Flex align="center" gap={4} style={{ marginInlineStart: 'auto', flex: 'none' }}>
                  <Button
                    type="text"
                    icon={<SearchOutlined style={{ fontSize: 17 }} />}
                    aria-label={t.mail.searchAll}
                    onClick={() => setSearchOpen(true)}
                    style={{ width: 36, height: 36 }}
                  />
                  <Button
                    type="text"
                    icon={<SyncOutlined spin={syncing} style={{ fontSize: 17 }} />}
                    aria-label={t.threads.syncNow}
                    disabled={!canSync || syncRequesting}
                    onClick={() => void triggerSync()}
                    style={{ width: 36, height: 36 }}
                  />
                  <Button
                    type="primary"
                    size="small"
                    className="mail-compose-btn"
                    icon={<EditOutlined />}
                    aria-label={t.layout.compose}
                    disabled={!accounts.data?.length}
                    onClick={startCompose}
                    style={{ width: 36, height: 34 }}
                  />
                </Flex>
              </>
            )
          ) : (
            <>
              {!narrow && (
                <Typography.Title level={5} ellipsis className="mail-view-title" style={{ margin: 0, minWidth: 0, flex: '0 1 auto', maxWidth: 280 }}>
                  {title}
                </Typography.Title>
              )}
              <SearchBox
                q={q}
                aiMode={aiMode}
                narrow={narrow}
                placeholder={aiMode ? t.mail.aiPlaceholder : narrow && !searching ? t.mail.searchIn(title) : t.mail.searchAll}
                onSearch={onSearch}
              />
              {!threadOnly && !(narrow && reader) && (
                <Segmented<MailLayout>
                  aria-label={t.mail.layout}
                  size={narrow ? 'small' : 'middle'}
                  disabled={saving}
                  value={layout}
                  options={[
                    { value: 'thread', label: t.mail.conversations },
                    { value: 'list', label: t.mail.list },
                  ]}
                  onChange={changeLayout}
                  style={{ flex: 'none' }}
                />
              )}
              <Button
                type="primary"
                className="mail-compose-btn"
                icon={<EditOutlined />}
                disabled={!accounts.data?.length}
                onClick={startCompose}
                style={{ flex: 'none' }}
              >
                {t.layout.compose}
              </Button>
            </>
          )}
        </Flex>
      )}
      {/* 多别名账户正交身份切换条：独立于左侧文件夹维度 */}
      {showAliasBar && (
        <div className="alias-pill-bar" role="tablist" aria-label={t.accountForm.aliases}>
          <button
            type="button"
            role="tab"
            aria-selected={!aliasParam}
            className={`alias-pill${!aliasParam ? ' active' : ''}`}
            onClick={() => selectAlias(null)}
          >
            <span>{t.layout.mail.all}</span>
            {!aliasScopeUnreadless && allScopeCount.unread > 0 ? (
              <span className="alias-pill-badge unread">{t.layout.shortCount(allScopeCount.unread)}</span>
            ) : allScopeCount.total > 0 ? (
              <span className="alias-pill-badge">{t.layout.shortCount(allScopeCount.total)}</span>
            ) : null}
          </button>
          {inlineAliasAddrs.map((addr) => {
            const addrLower = addr.toLowerCase();
            const active = aliasParam?.toLowerCase() === addrLower;
            const c = aliasScopeCount(addrLower);
            return (
              <button
                key={addr}
                type="button"
                role="tab"
                title={addr}
                aria-selected={active}
                className={`alias-pill${active ? ' active' : ''}${c.total === 0 && !active ? ' is-empty' : ''}`}
                onClick={() => selectAlias(addrLower)}
              >
                <span className="alias-pill-dot" style={{ background: colorFor(addrLower) }} />
                <span>{shortAliasLabel(addr, activeAccountAddrs)}</span>
                {!aliasScopeUnreadless && c.unread > 0 ? (
                  <span className="alias-pill-badge unread">{t.layout.shortCount(c.unread)}</span>
                ) : c.total > 0 ? (
                  <span className="alias-pill-badge">{t.layout.shortCount(c.total)}</span>
                ) : null}
              </button>
            );
          })}
          {hiddenAliasCount > 0 && activeAccount && (
            <Popover
              open={moreAliasesOpen}
              onOpenChange={(open) => {
                setMoreAliasesOpen(open);
                if (!open) setAliasSearch('');
              }}
              trigger="click"
              placement="bottomLeft"
              content={
                <div className="alias-more-popover">
                  {activeAccountAddrs.length > 10 && (
                    <Input
                      size="small"
                      allowClear
                      value={aliasSearch}
                      onChange={(e) => setAliasSearch(e.target.value)}
                      placeholder={t.accountForm.searchAliases}
                      style={{ marginBottom: 4 }}
                    />
                  )}
                  {(!aliasSearch.trim() || activeAccountAddrs[0]!.toLowerCase().includes(aliasSearch.trim().toLowerCase())) && (
                  <div className="alias-more-group">
                    <div className="alias-more-group-title">{t.accountForm.primaryEmail}</div>
                    {(() => {
                      const addr = activeAccountAddrs[0]!;
                      const addrLower = addr.toLowerCase();
                      const active = aliasParam?.toLowerCase() === addrLower;
                      const c = aliasScopeCount(addrLower);
                      return (
                        <button
                          type="button"
                          className={`alias-more-item${active ? ' active' : ''}`}
                          onClick={() => {
                            selectAlias(addrLower);
                            setMoreAliasesOpen(false);
                          }}
                        >
                          <span className="alias-pill-dot" style={{ background: colorFor(addrLower) }} />
                          <span className="alias-more-addr">{addr}</span>
                          {!aliasScopeUnreadless && c.unread > 0 ? (
                            <span className="alias-pill-badge unread">{t.layout.shortCount(c.unread)}</span>
                          ) : c.total > 0 ? (
                            <span className="alias-pill-badge">{t.layout.shortCount(c.total)}</span>
                          ) : null}
                        </button>
                      );
                    })()}
                  </div>
                  )}
                  {ALIAS_GROUP_ORDER.map((kind) => {
                    const needle = aliasSearch.trim().toLowerCase();
                    const groupAddrs = activeAccountAddrs
                      .slice(1)
                      .filter((a) => (aliasKindByEmail.get(a.toLowerCase()) ?? 'alias') === kind)
                      .filter((a) => !needle || a.toLowerCase().includes(needle));
                    if (!groupAddrs.length) return null;
                    return (
                      <div key={kind} className="alias-more-group">
                        <div className="alias-more-group-title">
                          <Tag style={{ marginInlineEnd: 0, fontSize: 10.5, lineHeight: '16px' }}>{t.accountForm.aliasKinds[kind]}</Tag>
                          <span>{groupAddrs.length}</span>
                        </div>
                        {groupAddrs.map((addr) => {
                          const addrLower = addr.toLowerCase();
                          const active = aliasParam?.toLowerCase() === addrLower;
                          const c = aliasScopeCount(addrLower);
                          return (
                            <button
                              key={addr}
                              type="button"
                              className={`alias-more-item${active ? ' active' : ''}`}
                              onClick={() => {
                                selectAlias(addrLower);
                                setMoreAliasesOpen(false);
                              }}
                            >
                              <span className="alias-pill-dot" style={{ background: colorFor(addrLower) }} />
                              <span className="alias-more-addr">{addr}</span>
                              {!aliasScopeUnreadless && c.unread > 0 ? (
                                <span className="alias-pill-badge unread">{t.layout.shortCount(c.unread)}</span>
                              ) : c.total > 0 ? (
                                <span className="alias-pill-badge">{t.layout.shortCount(c.total)}</span>
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                  <div className="alias-more-footer">
                    <Button
                      size="small"
                      type="text"
                      icon={<ScanOutlined />}
                      loading={scanningAccountAliases}
                      onClick={() => void scanActiveAccountAliases()}
                    >
                      {t.accountForm.scanForAccount}
                    </Button>
                  </div>
                </div>
              }
            >
              <button type="button" className="alias-pill alias-pill-more">
                <span>{t.accountForm.moreAliases(hiddenAliasCount)}</span>
                <DownOutlined style={{ fontSize: 10 }} />
              </button>
            </Popover>
          )}
        </div>
      )}
      {/* 窄屏列表单行快切带：在邮箱内显示该邮箱文件夹 + 未读筛选；在全局视图直接切常用视图（不重复显示标题） */}
      {narrow && !reader && !searchOpen && !q && (
        <div className="mail-quick-strip">
          <div className="mail-quick-views">
            {activeAccount ? (
              <>
                <button
                  type="button"
                  className={`mail-quick-pill${accountId === String(activeAccount.id) && !folderId ? ' active' : ''}`}
                  onClick={() => navigate(`/mail?account=${activeAccount.id}${aliasParam ? `&alias=${encodeURIComponent(aliasParam)}` : ''}`)}
                >
                  {t.layout.mail.inbox}
                </button>
                {activeAccountFolders.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className={`mail-quick-pill${folderId === String(f.id) ? ' active' : ''}`}
                    onClick={() => navigate(`/mail?folder=${f.id}${aliasParam ? `&alias=${encodeURIComponent(aliasParam)}` : ''}`)}
                  >
                    {folderLabel(f)}
                  </button>
                ))}
                <button
                  type="button"
                  className={`mail-quick-pill${unreadOnly ? ' active' : ''}`}
                  aria-pressed={unreadOnly}
                  onClick={() => setParam('filter', unreadOnly ? null : 'unread')}
                >
                  {t.threads.filterUnread}
                </button>
              </>
            ) : (
              QUICK_VIEWS.map((k) => {
                const active = !accountId && !folderId && !q && view === k;
                return (
                  <button
                    key={k}
                    type="button"
                    className={`mail-quick-pill${active ? ' active' : ''}`}
                    aria-pressed={active}
                    onClick={() => navigate(k === 'inbox' ? '/mail' : `/mail?view=${k}`)}
                  >
                    {t.layout.mail[k]}
                  </button>
                );
              })
            )}
          </div>
          {mobile && !threadOnly && (
            <Segmented<MailLayout>
              aria-label={t.mail.layout}
              size="small"
              disabled={saving}
              value={layout}
              options={[
                { value: 'thread', label: t.mail.conversations },
                { value: 'list', label: t.mail.list },
              ]}
              onChange={changeLayout}
              style={{ flex: 'none', marginInlineStart: 'auto' }}
            />
          )}
        </div>
      )}
      {/* 搜索条件标签；侧栏点进来的单个分类、标签筛选标题已经写明，不再重复 */}
      {!hideTop && searching && !aiMode && (
        <div style={{ padding: '6px 12px', borderBottom: `1px solid ${token.colorSplit}`, flex: 'none' }}>
          <SearchConditions q={q} onChange={(next) => onSearch(next, false)} />
        </div>
      )}
      {narrow ? (
        <div style={{ flex: 1, minHeight: 0 }}>{reader || threadList}</div>
      ) : (
        <Splitter className="mail-splitter" style={{ flex: 1, minHeight: 0 }}>
          <Splitter.Panel defaultSize="38%" min={280} max="60%">
            {threadList}
          </Splitter.Panel>
          <Splitter.Panel min={360}>
            {reader || (
              <Flex align="center" justify="center" style={{ height: '100%' }}>
                <Empty description={t.mail.selectToRead} />
              </Flex>
            )}
          </Splitter.Panel>
        </Splitter>
      )}

      {mobile && (
        <Drawer
          open={sheetOpen}
          onClose={() => setSheetOpen(false)}
          placement="bottom"
          size="78vh"
          closable={false}
          rootClassName="mailbox-sheet"
          styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' } }}
        >
          <div className="mailbox-sheet-handle" aria-hidden="true" />
          <Flex align="center" justify="space-between" className="mailbox-sheet-head">
            <Typography.Text strong style={{ fontSize: 15 }}>
              {t.layout.switchMailbox}
            </Typography.Text>
            <Button type="text" size="small" icon={<CloseOutlined />} aria-label={t.layout.closeNav} onClick={() => setSheetOpen(false)} />
          </Flex>
          <div className="mailbox-sheet-body">
            <div className="mailbox-sheet-sec">
              <div className="mailbox-sheet-sec-title">{t.layout.quickViews}</div>
              <div className="mailbox-sheet-views">
                {sheetViews.map((sv) => {
                  const active = !accountId && !folderId && !q && view === sv.key;
                  return (
                    <button key={sv.key} type="button" className={`mailbox-sheet-chip${active ? ' active' : ''}`} onClick={() => goSheet(sv.to)}>
                      <span>{sv.label}</span>
                      {sv.count ? <span className="mailbox-sheet-count">{t.layout.shortCount(sv.count)}</span> : null}
                    </button>
                  );
                })}
              </div>
            </div>

            {!!accounts.data?.length && (
              <div className="mailbox-sheet-sec">
                <div className="mailbox-sheet-sec-title">{t.layout.mail.accounts}</div>
                <div className="mailbox-sheet-accounts">
                  {accounts.data.map((a) => {
                    const accFolders = sortFolders((folders.data ?? []).filter((f) => f.accountId === a.id && f.syncEnabled && !isInboxFolder(f)));
                    const accActive = accountId === String(a.id) && !folderId;
                    const addrCount = accountAddresses(a).length;
                    return (
                      <div key={a.id} className={`mailbox-sheet-account${activeAccountId === a.id ? ' active' : ''}`}>
                        <button type="button" className="mailbox-sheet-account-main" onClick={() => goSheet(`/mail?account=${a.id}`)}>
                          <SenderAvatar
                            address={a.email}
                            name={a.name}
                            size={30}
                            iconDomain={accountIconDomain(a)}
                            color={a.color ?? colorFor(a.id)}
                            text={a.name.trim().slice(0, 1).toUpperCase()}
                          />
                          <div style={{ minWidth: 0, flex: 1, textAlign: 'start' }}>
                            <Typography.Text strong ellipsis style={{ display: 'block' }}>
                              {a.name}
                            </Typography.Text>
                            <Typography.Text type="secondary" ellipsis style={{ display: 'block', fontSize: 12 }}>
                              {a.email}
                              {addrCount > 1 ? ` · ${addrCount}` : ''}
                            </Typography.Text>
                          </div>
                          {a.status === 'error' && <span className="mailbox-sheet-err" title={a.lastError ?? undefined} />}
                          {a.inboxUnread > 0 && <span className="mailbox-sheet-count">{t.layout.shortCount(a.inboxUnread)}</span>}
                        </button>
                        {accFolders.length > 0 && (
                          <div className="mailbox-sheet-folders">
                            <button
                              type="button"
                              className={`mailbox-sheet-folder${accActive ? ' active' : ''}`}
                              onClick={() => goSheet(`/mail?account=${a.id}`)}
                            >
                              {t.layout.mail.inbox}
                            </button>
                            {accFolders.map((f) => (
                              <button
                                key={f.id}
                                type="button"
                                className={`mailbox-sheet-folder${folderId === String(f.id) ? ' active' : ''}`}
                                onClick={() => goSheet(`/mail?folder=${f.id}`)}
                              >
                                {folderLabel(f)}
                                {f.unreadCount > 0 ? ` (${t.layout.shortCount(f.unreadCount)})` : ''}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="mailbox-sheet-sec">
              <div className="mailbox-sheet-sec-title">{t.layout.mail.categories}</div>
              <div className="mailbox-sheet-chips">
                {SHEET_CATEGORIES.map((c) => {
                  const active = category === c;
                  const count = st?.categories[c]?.unread || st?.categories[c]?.total;
                  return (
                    <button
                      key={c}
                      type="button"
                      className={`mailbox-sheet-chip${active ? ' active' : ''}`}
                      onClick={() => goSheet(`/mail?view=all&q=${encodeURIComponent(categoryQuery(c))}`)}
                    >
                      <span>{CATEGORY_META[c]?.label ?? c}</span>
                      {count ? <span className="mailbox-sheet-count">{t.layout.shortCount(count)}</span> : null}
                    </button>
                  );
                })}
              </div>
            </div>

            {pinnedLabels.length > 0 && (
              <div className="mailbox-sheet-sec">
                <div className="mailbox-sheet-sec-title">{t.layout.mail.labels}</div>
                <div className="mailbox-sheet-chips">
                  {pinnedLabels.map((l) => {
                    const active = Boolean(labelName && labelHasName(l, labelName));
                    return (
                      <button
                        key={l.id}
                        type="button"
                        className={`mailbox-sheet-chip${active ? ' active' : ''}`}
                        onClick={() => goSheet(`/mail?view=all&q=${encodeURIComponent(labelQuery(nameOf(l)))}`)}
                      >
                        <span
                          className="nav-label-dot"
                          style={{ background: (token as unknown as Record<string, string>)[l.color] ?? token.colorPrimary }}
                        />
                        <span>{nameOf(l)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </Drawer>
      )}
    </Flex>
  );
}
