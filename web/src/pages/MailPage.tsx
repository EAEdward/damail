import { CloseOutlined, DownOutlined, EditOutlined, InboxOutlined, SearchOutlined, SyncOutlined } from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import { App, Button, Drawer, Empty, Flex, Grid, Splitter, Typography, theme } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { api } from '../api';
import { AiSearchResults } from '../components/AiSearchResults';
import { useCompose } from '../components/Compose';
import { CATEGORY_META } from '../components/Insight';
import { labelHasName, labelName as nameOf } from '../components/Labels';
import { SearchBox, SearchConditions, searchLang } from '../components/SearchBox';
import { SenderAvatar } from '../components/SenderAvatar';
import { ThreadList } from '../components/ThreadList';
import { ThreadView } from '../components/ThreadView';
import { useAccounts, useFolders, useLabels, useStats } from '../hooks/data';
import { t, useLocale } from '../i18n';
import { accountAddresses, accountIconDomain, colorFor, folderLabel, sortFolders } from '../lib/format';
import { useIsMobile } from '../lib/responsive';
import { categoryOfQuery, categoryQuery, labelOfQuery, labelQuery, localizeQuery, normalizeQuery, toOfQuery, toQuery } from '../lib/search';

const QUICK_VIEWS = ['inbox', 'unread', 'important', 'waiting', 'starred', 'sent'] as const;
const SHEET_CATEGORIES = ['finance', 'shipping', 'verification', 'work', 'personal', 'social', 'notification', 'marketing'] as const;

export function MailPage() {
  const { token } = theme.useToken();
  const { message } = App.useApp();
  const qc = useQueryClient();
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
  const selected = params.get('thread');
  const hideTop = Boolean(mobile && selected);
  const unreadOnly = params.get('filter') === 'unread';

  const [sheetOpen, setSheetOpen] = useState(false);
  const aliasFilter = accountId && !aiMode ? toOfQuery(q) : null;
  const [searchOpen, setSearchOpen] = useState(Boolean(q) && !aliasFilter);
  useEffect(() => {
    if (q && !aliasFilter) setSearchOpen(true);
  }, [q, aliasFilter]);

  const folder = folderId ? folders.data?.find((x) => String(x.id) === folderId) : undefined;
  const inTrash = folder?.specialUse === '\\Trash';
  // 某个邮箱的垃圾邮件文件夹，或所有邮箱的垃圾邮件视图：列表上的「归档」换成「移回收件箱」
  const inJunk = folder ? folder.specialUse === '\\Junk' : !accountId && view === 'junk';
  // 全部邮箱视图：同一封邮件收到多个邮箱时列表里合成一条（和服务端 listThreads 的判断一致）
  const merged = !accountId && !folderId && !aiMode;

  const activeAccountId = folder ? folder.accountId : accountId ? Number(accountId) : null;
  const activeAccount = activeAccountId ? (accounts.data?.find((a) => a.id === activeAccountId) ?? null) : null;
  const enabledAccounts = useMemo(() => (accounts.data ?? []).filter((a) => a.enabled), [accounts.data]);
  const targetAccounts = activeAccountId ? (activeAccount?.enabled ? [activeAccount] : []) : enabledAccounts;
  const canSync = targetAccounts.length > 0;
  const startCompose = () => compose({ mode: 'new', accountId: activeAccountId ?? accounts.data?.[0]?.id });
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
    const accName = accounts.data?.find((a) => String(a.id) === accountId)?.name;
    title = mobile || !accName ? aliasFilter : `${accName} · ${aliasFilter}`;
  } else if (q) title = aiMode ? t.mail.aiSearchTitle(q) : t.mail.searchTitle(localizeQuery(q, lang));

  // 正在搜索时标题是「搜索：…」，窄屏占位符不再拿它拼「搜索搜索：…」
  const searching = Boolean(q) && !category && !labelName && !aliasFilter;

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next);
  };

  const onSearch = (raw: string, ai = aiMode) => {
    // 普通搜索把中文写法换成英文语法；AI 搜索是自然语言，原样交给模型
    const value = ai ? raw.trim() : normalizeQuery(raw);
    const next = new URLSearchParams(params);
    next.delete('thread');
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

  const threadList = aiMode ? (
    <AiSearchResults q={q} selected={selected} onSelect={(id) => setParam('thread', id)} onPlain={() => onSearch(q, false)} />
  ) : (
    <ThreadList
      view={view}
      accountId={accountId}
      folderId={folderId}
      inTrash={inTrash}
      inJunk={inJunk}
      q={q}
      selected={selected}
      onSelect={(id) => setParam('thread', id)}
      onRemoved={(ids) => selected && ids.includes(selected) && setParam('thread', null)}
      unreadOnly={unreadOnly}
      onUnreadOnly={(on) => setParam('filter', on ? 'unread' : null)}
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
      {/* 窄屏列表单行快切带：在邮箱内显示该邮箱文件夹 + 未读筛选；在全局视图直接切常用视图（不重复显示标题） */}
      {narrow && !selected && !searchOpen && !q && (
        <div className="mail-quick-strip">
          <div className="mail-quick-views">
            {activeAccount ? (
              <>
                <button
                  type="button"
                  className={`mail-quick-pill${accountId === String(activeAccount.id) && !folderId ? ' active' : ''}`}
                  onClick={() => navigate(`/mail?account=${activeAccount.id}`)}
                >
                  {t.layout.mail.inbox}
                </button>
                {activeAccountFolders.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className={`mail-quick-pill${folderId === String(f.id) ? ' active' : ''}`}
                    onClick={() => navigate(`/mail?folder=${f.id}`)}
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
        </div>
      )}
      {/* 搜索条件标签；侧栏点进来的单个分类、标签筛选标题已经写明，不再重复 */}
      {!hideTop && searching && !aiMode && (
        <div style={{ padding: '6px 12px', borderBottom: `1px solid ${token.colorSplit}`, flex: 'none' }}>
          <SearchConditions q={q} onChange={(next) => onSearch(next, false)} />
        </div>
      )}
      {narrow ? (
        <div style={{ flex: 1, minHeight: 0 }}>
          {selected ? (
            <ThreadView
              key={selected}
              threadId={selected}
              inTrash={inTrash}
              merged={merged}
              onBack={() => setParam('thread', null)}
              onDone={() => setParam('thread', null)}
            />
          ) : (
            threadList
          )}
        </div>
      ) : (
        <Splitter className="mail-splitter" style={{ flex: 1, minHeight: 0 }}>
          <Splitter.Panel defaultSize="38%" min={280} max="60%">
            {threadList}
          </Splitter.Panel>
          <Splitter.Panel min={340}>
            {selected ? (
              <ThreadView key={selected} threadId={selected} inTrash={inTrash} merged={merged} onDone={() => setParam('thread', null)} />
            ) : (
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
                    const addrs = accountAddresses(a);
                    const accActive = accountId === String(a.id) && !folderId;
                    return (
                      <div key={a.id} className={`mailbox-sheet-account${accActive ? ' active' : ''}`}>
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
                            </Typography.Text>
                          </div>
                          {a.status === 'error' && <span className="mailbox-sheet-err" title={a.lastError ?? undefined} />}
                          {a.inboxUnread > 0 && <span className="mailbox-sheet-count">{t.layout.shortCount(a.inboxUnread)}</span>}
                        </button>
                        {(accFolders.length > 0 || addrs.length > 1) && (
                          <div className="mailbox-sheet-folders">
                            <button
                              type="button"
                              className={`mailbox-sheet-folder${accActive && !aliasFilter ? ' active' : ''}`}
                              onClick={() => goSheet(`/mail?account=${a.id}`)}
                            >
                              {t.layout.mail.inbox}
                            </button>
                            {addrs.length > 1 &&
                              addrs.map((addr) => (
                                <button
                                  key={addr}
                                  type="button"
                                  className={`mailbox-sheet-folder${accActive && aliasFilter?.toLowerCase() === addr.toLowerCase() ? ' active' : ''}`}
                                  onClick={() => goSheet(`/mail?account=${a.id}&q=${encodeURIComponent(toQuery(addr))}`)}
                                >
                                  {addr}
                                </button>
                              ))}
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
