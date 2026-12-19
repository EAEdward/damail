import { eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, settings, type AliasKind, type SendAlias } from '../db/schema.js';
import { bus } from '../lib/events.js';
import { accountConfiguredAddresses, assignedAliasKeysSql, baseCanonicalEmail, buildAliasKeyResolver, canonEmailSql } from './account-aliases.js';

const IGNORED_SETTINGS_KEY = 'alias_scan_ignored';
const AUTO_CHECK_DEBOUNCE_MS = 3_000;
const AUTO_PRUNE_COOLDOWN_MS = 5_000;
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const RELAY_DOMAINS = new Set([
  'privaterelay.appleid.com',
  'duck.com',
  'mozmail.com',
  'relay.firefox.com',
  'simplelogin.co',
  'simplelogin.com',
  'anonaddy.me',
  'addy.io',
  'slmail.me',
  'aleeas.com',
  'passmail.net',
  'passinbox.com',
]);

export const CONSUMER_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'qq.com',
  'foxmail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  '163.com',
  '126.com',
  'yeah.net',
  'yahoo.com',
  'proton.me',
  'protonmail.com',
]);

const SYSTEM_LOCAL_RE = /^(no-?reply|donotreply|mailer-daemon|postmaster|bounce|bounces|srs0=|prvs=|verp|daemon|notifications?|alerts?|auto-?confirm)$/i;
const OUTLOOK_SHADOW_RE = /^outlook_[0-9a-f]{12,}@outlook\.com$/i;

export type AliasCandidate = {
  email: string;
  kind: AliasKind;
  suggestedName?: string;
  messageCount: number;
  sentCount: number;
  lastDate: string | null;
  autoAdopt: boolean;
  alreadyConfigured: boolean;
  ignored: boolean;
  source?: 'manual' | 'auto';
};

export type AliasScanResult = {
  accountId: number;
  accountName: string;
  primaryEmail: string;
  totalDiscovered: number;
  recommendedCount: number;
  candidates: AliasCandidate[];
  countsByKind: Record<AliasKind, number>;
};

export type AliasApplyResult = {
  accountId: number;
  added: SendAlias[];
  removed: string[];
  backfilled: number;
  ignoredCount: number;
  aliases: SendAlias[];
  scan: AliasScanResult;
};

function splitEmail(raw: string): { email: string; local: string; domain: string } | null {
  const email = raw.trim().toLowerCase();
  if (!SIMPLE_EMAIL_RE.test(email)) return null;
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return null;
  return { email, local: email.slice(0, at), domain: email.slice(at + 1) };
}

/** 过滤明显不是有效独立别名的噪声地址（主邮箱、Gmail 点变体、Outlook 内部影子地址、系统发件地址） */
export function isNoiseAlias(email: string, primaryEmail: string): boolean {
  const parsed = splitEmail(email);
  const primary = splitEmail(primaryEmail);
  if (!parsed || !primary) return true;
  if (parsed.email === primary.email) return true;
  if (OUTLOOK_SHADOW_RE.test(parsed.email)) return true;
  if (SYSTEM_LOCAL_RE.test(parsed.local)) return true;
  // 非 +tag 变体若与主邮箱规范地址一致（如 Gmail 的点号变体），自动归并，不单独作为别名
  if (!parsed.local.includes('+') && baseCanonicalEmail(parsed.email) === baseCanonicalEmail(primary.email)) {
    return true;
  }
  return false;
}

/** 识别随机生成的一次性邮箱前缀（避开 github001、project002、muse.us03 等人类可读名称） */
export function isLikelyRandomDisposable(localPart: string): boolean {
  const clean = localPart.toLowerCase().replace(/[._-]/g, '');
  if (clean.length < 8) return false;
  if (/^[a-z]{3,}\d{1,4}$/.test(clean)) return false;

  const digits = (clean.match(/\d/g) ?? []).length;
  const letters = (clean.match(/[a-z]/g) ?? []).length;
  if (digits > 0 && letters > 0) {
    let transitions = 0;
    for (let i = 1; i < clean.length; i++) {
      const prevDigit = clean[i - 1]! >= '0' && clean[i - 1]! <= '9';
      const curDigit = clean[i]! >= '0' && clean[i]! <= '9';
      if (prevDigit !== curDigit) transitions++;
    }
    if (transitions >= 2) return true;
    if (/^\d/.test(clean) && letters >= 4) return true;
    return false;
  }

  if (letters === clean.length && clean.length >= 9) {
    const vowels = (clean.match(/[aeiou]/g) ?? []).length;
    if (vowels / clean.length < 0.22) return true;
  }
  return false;
}

/** 按域名特征、子地址与随机度将候选别名归入 5 个分类并给出是否建议自动采纳 */
export function classifyAliasCandidate(
  email: string,
  primaryEmail: string,
  stats: { messageCount: number; sentCount: number },
): { kind: AliasKind; suggestedName?: string; autoAdopt: boolean } {
  const parsed = splitEmail(email);
  const primary = splitEmail(primaryEmail);
  if (!parsed) return { kind: 'alias', autoAdopt: false };

  const { local, domain } = parsed;
  const primaryDomain = primary?.domain ?? '';

  if (RELAY_DOMAINS.has(domain)) {
    return {
      kind: 'relay',
      autoAdopt: stats.sentCount > 0 || stats.messageCount >= 3,
    };
  }

  if (local.includes('+')) {
    const tag = local.slice(local.indexOf('+') + 1).trim();
    return {
      kind: 'plus',
      ...(tag ? { suggestedName: tag } : {}),
      autoAdopt: stats.sentCount > 0 || stats.messageCount >= 2,
    };
  }

  if (stats.sentCount === 0 && stats.messageCount <= 2 && isLikelyRandomDisposable(local)) {
    return { kind: 'disposable', autoAdopt: false };
  }

  if (domain !== primaryDomain && !CONSUMER_DOMAINS.has(domain)) {
    return {
      kind: 'domain',
      autoAdopt: stats.sentCount > 0 || stats.messageCount >= 3,
    };
  }

  return {
    kind: 'alias',
    autoAdopt: stats.sentCount > 0 || stats.messageCount >= 2,
  };
}

/** 根据邮箱与主邮箱推断稳定分类（用于手动新增与存量别名补齐 kind） */
export function inferAliasKind(email: string, primaryEmail: string): AliasKind {
  return classifyAliasCandidate(email, primaryEmail, { messageCount: 5, sentCount: 1 }).kind;
}

// ---- 忽略列表持久化（settings 表 alias_scan_ignored） ----

async function readIgnoredMap(): Promise<Record<string, string[]>> {
  const row = await db.query.settings.findFirst({ where: eq(settings.key, IGNORED_SETTINGS_KEY) });
  const raw = row?.value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase());
  }
  return out;
}

async function writeIgnoredMap(map: Record<string, string[]>) {
  await db
    .insert(settings)
    .values({ key: IGNORED_SETTINGS_KEY, value: map })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: map, updatedAt: new Date() },
    });
}

export async function getIgnoredAliases(accountId: number): Promise<string[]> {
  const map = await readIgnoredMap();
  return map[String(accountId)] ?? [];
}

export async function addIgnoredAliases(accountId: number, emails: string[]): Promise<number> {
  const add = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => SIMPLE_EMAIL_RE.test(e)))];
  if (!add.length) return 0;
  const map = await readIgnoredMap();
  const key = String(accountId);
  const current = new Set(map[key] ?? []);
  let added = 0;
  for (const email of add) {
    if (!current.has(email)) {
      current.add(email);
      added++;
    }
  }
  if (added) {
    map[key] = [...current];
    await writeIgnoredMap(map);
  }
  return added;
}

export async function removeIgnoredAliases(accountId: number, emails: string[]): Promise<number> {
  const remove = new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  if (!remove.size) return 0;
  const map = await readIgnoredMap();
  const key = String(accountId);
  const existing = map[key] ?? [];
  const next = existing.filter((e) => !remove.has(e));
  if (next.length !== existing.length) {
    map[key] = next;
    await writeIgnoredMap(map);
    return existing.length - next.length;
  }
  return 0;
}

function emptyCountsByKind(): Record<AliasKind, number> {
  return { alias: 0, plus: 0, domain: 0, relay: 0, disposable: 0 };
}

/** 扫描指定账户历史邮件中的投递头（deliveredTo）与发件人（已发送 / 草稿），输出分类后的别名候选列表 */
export async function scanAccountAliases(accountId: number): Promise<AliasScanResult | null> {
  const acc = await db.query.accounts.findFirst({ where: eq(accounts.id, accountId) });
  if (!acc) return null;

  const sentRes = await db.execute<{ email: string; cnt: number; last_date: string | null }>(
    sql`SELECT lower(trim(m.from_address)) AS email, count(*)::int AS cnt, max(m.date)::text AS last_date
        FROM messages m
        JOIN folders f ON f.id = m.folder_id
        WHERE m.account_id = ${accountId}
          AND f.special_use IN ('\\Sent', '\\Drafts')
          AND m.from_address IS NOT NULL
        GROUP BY 1`,
  );

  const deliveredRes = await db.execute<{ email: string; cnt: number; last_date: string | null }>(
    sql`SELECT lower(trim(d.addr)) AS email, count(*)::int AS cnt, max(m.date)::text AS last_date
        FROM messages m
        JOIN folders f ON f.id = m.folder_id
        CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(m.list_info->'deliveredTo', '[]'::jsonb)) AS d(addr)
        WHERE m.account_id = ${accountId}
          AND coalesce(f.special_use, '') NOT IN ('\\Trash', '\\Junk')
        GROUP BY 1`,
  );

  const statsMap = new Map<string, { messageCount: number; sentCount: number; lastDate: string | null }>();
  const mergeStat = (rawEmail: string, cnt: number, isSent: boolean, lastDate: string | null) => {
    const email = rawEmail.trim().toLowerCase();
    if (!email || !SIMPLE_EMAIL_RE.test(email)) return;
    const prev = statsMap.get(email) ?? { messageCount: 0, sentCount: 0, lastDate: null };
    prev.messageCount += Number(cnt) || 0;
    if (isSent) prev.sentCount += Number(cnt) || 0;
    if (lastDate && (!prev.lastDate || lastDate > prev.lastDate)) prev.lastDate = lastDate;
    statsMap.set(email, prev);
  };

  for (const r of sentRes.rows) mergeStat(r.email, r.cnt, true, r.last_date);
  for (const r of deliveredRes.rows) mergeStat(r.email, r.cnt, false, r.last_date);

  const configuredMap = new Map<string, SendAlias>();
  const configuredNonPlusCanon = new Set<string>();
  for (const a of acc.aliases ?? []) {
    const lower = a.email.trim().toLowerCase();
    configuredMap.set(lower, a);
    if (!lower.includes('+')) {
      const c = baseCanonicalEmail(lower);
      if (c) configuredNonPlusCanon.add(c);
    }
  }
  const ignoredSet = new Set(await getIgnoredAliases(accountId));

  const candidates: AliasCandidate[] = [];
  const countsByKind = emptyCountsByKind();
  const isCloudMail = acc.protocol === 'cloudmail';

  for (const [email, stat] of statsMap.entries()) {
    const configured = configuredMap.get(email);
    if (!configured) {
      if (isNoiseAlias(email, acc.email)) continue;
      // 跳过已配置非 +tag 别名的 Gmail 点号变体，避免重复
      if (!email.includes('+') && configuredNonPlusCanon.has(baseCanonicalEmail(email))) continue;
    }

    const classified = classifyAliasCandidate(email, acc.email, stat);
    const kind = configured?.kind ?? classified.kind;
    // CloudMail 为自建多邮箱/泛解析实例：每个有有效邮件的地址都自动识别，清空邮件后由 pruneEmptyAutoAliases 自动消失
    const autoAdopt = isCloudMail ? stat.messageCount >= 1 : classified.autoAdopt;
    countsByKind[kind]++;

    candidates.push({
      email,
      kind,
      ...(classified.suggestedName ? { suggestedName: classified.suggestedName } : {}),
      messageCount: stat.messageCount,
      sentCount: stat.sentCount,
      lastDate: stat.lastDate,
      autoAdopt,
      alreadyConfigured: Boolean(configured),
      ignored: ignoredSet.has(email),
      ...(configured ? { source: configured.source ?? 'manual' } : {}),
    });
  }

  candidates.sort((a, b) => {
    if (a.alreadyConfigured !== b.alreadyConfigured) return a.alreadyConfigured ? 1 : -1;
    if (a.ignored !== b.ignored) return a.ignored ? 1 : -1;
    if (a.autoAdopt !== b.autoAdopt) return a.autoAdopt ? -1 : 1;
    if (b.messageCount !== a.messageCount) return b.messageCount - a.messageCount;
    return a.email.localeCompare(b.email);
  });

  const recommendedCount = candidates.filter((c) => c.autoAdopt && !c.alreadyConfigured && !c.ignored).length;

  return {
    accountId: acc.id,
    accountName: acc.name,
    primaryEmail: acc.email,
    totalDiscovered: candidates.length,
    recommendedCount,
    candidates,
    countsByKind,
  };
}

/**
 * 计算指定账户在非 Trash/Junk 文件夹下当前仍有邮件关联的规范别名 key 集合。
 * 与 scanAccountAliases 的发现源（deliveredTo、Sent/Drafts from_address）以及
 * assignedAliasKeysSql / to / cc 保持完全一致，避免「刚识别就被误清」的往返抖动。
 */
async function loadActiveAliasKeys(
  accountId: number,
  acc: { email: string; aliases: SendAlias[] | null },
): Promise<Set<string>> {
  const { exactList } = buildAliasKeyResolver(accountConfiguredAddresses(acc));
  const fromCanon = canonEmailSql(sql`coalesce(m.from_address, '')`, exactList);
  const visCanon = canonEmailSql(sql`coalesce(r.el->>'address', '')`, exactList);
  const delivCanon = canonEmailSql(sql`d.addr`, exactList);

  const activeRes = await db.execute<{ key: string }>(
    sql`SELECT DISTINCT k AS key
        FROM (
          SELECT unnest(${assignedAliasKeysSql(sql`m`, sql`f`, acc)}) AS k
          FROM messages m
          JOIN folders f ON f.id = m.folder_id
          WHERE m.account_id = ${accountId}
            AND coalesce(f.special_use, '') NOT IN ('\\Trash', '\\Junk')
          UNION
          SELECT ${delivCanon} AS k
          FROM messages m
          JOIN folders f ON f.id = m.folder_id
          CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(m.list_info->'deliveredTo', '[]'::jsonb)) AS d(addr)
          WHERE m.account_id = ${accountId}
            AND coalesce(f.special_use, '') NOT IN ('\\Trash', '\\Junk')
          UNION
          SELECT ${fromCanon} AS k
          FROM messages m
          JOIN folders f ON f.id = m.folder_id
          WHERE m.account_id = ${accountId}
            AND f.special_use IN ('\\Sent', '\\Drafts')
            AND m.from_address IS NOT NULL
          UNION
          SELECT ${visCanon} AS k
          FROM messages m
          JOIN folders f ON f.id = m.folder_id
          CROSS JOIN LATERAL jsonb_array_elements(coalesce(m."to", '[]'::jsonb) || coalesce(m.cc, '[]'::jsonb)) AS r(el)
          WHERE m.account_id = ${accountId}
            AND coalesce(f.special_use, '') NOT IN ('\\Trash', '\\Junk')
        ) t
        WHERE k <> ''`,
  );
  return new Set(activeRes.rows.map((r) => r.key));
}

/**
 * 清理已无任何有效邮件（排除 Trash/Junk）的自动识别别名（source === 'auto'）。
 * - 手动添加或配置在环境变量中的别名（source !== 'auto'）永远保留；
 * - 被清理的自动别名不会写入 alias_scan_ignored，之后若有新邮件或从回收站恢复会重新识别。
 */
export async function pruneEmptyAutoAliases(
  accountId: number,
): Promise<{ removed: string[]; aliases: SendAlias[] }> {
  const acc = await db.query.accounts.findFirst({ where: eq(accounts.id, accountId) });
  if (!acc) return { removed: [], aliases: [] };
  const existing = acc.aliases ?? [];
  if (!existing.some((a) => a.source === 'auto')) {
    return { removed: [], aliases: existing };
  }

  const activeKeys = await loadActiveAliasKeys(accountId, acc);
  const { resolve } = buildAliasKeyResolver(accountConfiguredAddresses(acc));

  const nextAliases: SendAlias[] = [];
  const removed: string[] = [];
  for (const alias of existing) {
    if (alias.source !== 'auto') {
      nextAliases.push(alias);
      continue;
    }
    const key = resolve(alias.email);
    if (key && activeKeys.has(key)) {
      nextAliases.push(alias);
    } else {
      removed.push(alias.email);
    }
  }

  if (removed.length > 0) {
    await db.update(accounts).set({ aliases: nextAliases }).where(eq(accounts.id, accountId));
    bus.publish({ type: 'messages.updated', accountId, folderId: 0 });
    console.log(`[aliases] 账户 ${accountId} 清空邮件后已自动移除空别名: ${removed.join(', ')}`);
  }

  return { removed, aliases: nextAliases };
}

/** 将扫描到的推荐别名或用户勾选项写回 accounts.aliases，清理已清空的自动别名，并同步补齐已有别名的 kind */
export async function applyScannedAliases(
  accountId: number,
  opts?: {
    includeEmails?: string[];
    ignoreEmails?: string[];
    maxAuto?: number;
    backfillExistingKind?: boolean;
  },
): Promise<AliasApplyResult | null> {
  const acc = await db.query.accounts.findFirst({ where: eq(accounts.id, accountId) });
  if (!acc) return null;

  let ignoredCount = 0;
  const ignoreSet = new Set((opts?.ignoreEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
  if (ignoreSet.size) {
    ignoredCount = await addIgnoredAliases(accountId, [...ignoreSet]);
  }

  const scan = await scanAccountAliases(accountId);
  if (!scan) return null;

  const primaryLower = acc.email.trim().toLowerCase();
  const backfillKind = opts?.backfillExistingKind !== false;
  const explicitIncludeSet = new Set((opts?.includeEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
  const hasAutoAliases = (acc.aliases ?? []).some((a) => a.source === 'auto');
  const activeKeys = hasAutoAliases ? await loadActiveAliasKeys(accountId, acc) : null;
  const { resolve } = hasAutoAliases ? buildAliasKeyResolver(accountConfiguredAddresses(acc)) : { resolve: () => '' };

  let backfilled = 0;
  const removed: string[] = [];

  // 先复制已有别名；移除被 ignore 或已无有效邮件的 source === 'auto' 别名
  const nextAliases: SendAlias[] = [];
  const seenLower = new Set<string>([primaryLower]);
  for (const existing of acc.aliases ?? []) {
    const lower = existing.email.trim().toLowerCase();
    if (!lower || seenLower.has(lower)) continue;
    if (existing.source === 'auto') {
      if (ignoreSet.has(lower)) {
        removed.push(existing.email);
        continue;
      }
      if (!explicitIncludeSet.has(lower) && activeKeys && !activeKeys.has(resolve(existing.email))) {
        removed.push(existing.email);
        continue;
      }
    }
    seenLower.add(lower);
    if (backfillKind && !existing.kind) {
      backfilled++;
      nextAliases.push({
        ...existing,
        email: existing.email.trim(),
        kind: inferAliasKind(lower, primaryLower),
        source: existing.source ?? 'manual',
      });
    } else {
      nextAliases.push(existing);
    }
  }

  const added: SendAlias[] = [];
  if (opts?.includeEmails) {
    const includeList = [...explicitIncludeSet];
    await removeIgnoredAliases(accountId, includeList);
    const byEmail = new Map(scan.candidates.map((c) => [c.email, c]));
    for (const email of includeList) {
      if (!SIMPLE_EMAIL_RE.test(email) || seenLower.has(email)) continue;
      seenLower.add(email);
      const cand = byEmail.get(email);
      const kind = cand?.kind ?? inferAliasKind(email, primaryLower);
      // 用户在设置弹窗中显式勾选导入的别名视为手动添加，清空邮件时不会自动移除
      const entry: SendAlias = {
        email,
        ...(cand?.suggestedName ? { name: cand.suggestedName } : {}),
        kind,
        source: 'manual',
      };
      nextAliases.push(entry);
      added.push(entry);
    }
  } else {
    const defaultMaxAuto = acc.protocol === 'cloudmail' ? 500 : 12;
    const maxAuto = opts?.maxAuto ?? defaultMaxAuto;
    const picked = scan.candidates.filter((c) => c.autoAdopt && !c.alreadyConfigured && !c.ignored).slice(0, maxAuto);
    for (const cand of picked) {
      if (seenLower.has(cand.email)) continue;
      seenLower.add(cand.email);
      const entry: SendAlias = {
        email: cand.email,
        ...(cand.suggestedName ? { name: cand.suggestedName } : {}),
        kind: cand.kind,
        source: 'auto',
      };
      nextAliases.push(entry);
      added.push(entry);
    }
  }

  const changed = added.length > 0 || removed.length > 0 || backfilled > 0 || nextAliases.length !== (acc.aliases ?? []).length;
  if (changed) {
    await db.update(accounts).set({ aliases: nextAliases }).where(eq(accounts.id, accountId));
    bus.publish({ type: 'messages.updated', accountId, folderId: 0 });
  }

  const finalScan = changed ? (await scanAccountAliases(accountId)) ?? scan : scan;
  return {
    accountId,
    added,
    removed,
    backfilled,
    ignoredCount,
    aliases: nextAliases,
    scan: finalScan,
  };
}

/** 对全部启用账户执行别名扫描（apply=true 时自动采纳推荐别名并补齐存量 kind） */
export async function autoScanAllAccounts(opts?: { apply?: boolean }) {
  const rows = await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.enabled, true)).orderBy(accounts.id);
  const results: Array<{
    accountId: number;
    accountName: string;
    primaryEmail: string;
    totalDiscovered: number;
    recommendedCount: number;
    added: SendAlias[];
    backfilled: number;
  }> = [];
  let totalAdded = 0;
  let totalDiscovered = 0;

  for (const row of rows) {
    if (opts?.apply) {
      const applied = await applyScannedAliases(row.id);
      if (!applied) continue;
      totalAdded += applied.added.length;
      totalDiscovered += applied.scan.totalDiscovered;
      results.push({
        accountId: applied.accountId,
        accountName: applied.scan.accountName,
        primaryEmail: applied.scan.primaryEmail,
        totalDiscovered: applied.scan.totalDiscovered,
        recommendedCount: applied.scan.recommendedCount,
        added: applied.added,
        backfilled: applied.backfilled,
      });
    } else {
      const scan = await scanAccountAliases(row.id);
      if (!scan) continue;
      totalDiscovered += scan.totalDiscovered;
      results.push({
        accountId: scan.accountId,
        accountName: scan.accountName,
        primaryEmail: scan.primaryEmail,
        totalDiscovered: scan.totalDiscovered,
        recommendedCount: scan.recommendedCount,
        added: [],
        backfilled: 0,
      });
    }
  }

  return { accounts: results, totalAdded, totalDiscovered };
}

// ---- 入库后轻量节流自动检查 ----

const lastAutoPrune = new Map<number, number>();
const runningAutoPrune = new Set<number>();

export function scheduleAutoAliasPrune(accountId: number) {
  const now = Date.now();
  const prev = lastAutoPrune.get(accountId) ?? 0;
  if (now - prev < AUTO_PRUNE_COOLDOWN_MS || runningAutoPrune.has(accountId)) return;
  lastAutoPrune.set(accountId, now);
  runningAutoPrune.add(accountId);
  void pruneEmptyAutoAliases(accountId)
    .catch((err) => {
      console.warn(`[aliases] 账户 ${accountId} 自动清理空别名失败:`, (err as Error).message);
    })
    .finally(() => {
      runningAutoPrune.delete(accountId);
    });
}

const pendingAutoCheckTimers = new Map<number, NodeJS.Timeout>();
const runningAutoCheck = new Set<number>();
const rerunAutoCheck = new Set<number>();

/** 尾沿防抖：批量拉信时只等最后一批结束后 3 秒跑一次完整扫描，避免首封邮件吞掉整批 */
export function scheduleAutoAliasCheck(accountId: number) {
  const existing = pendingAutoCheckTimers.get(accountId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    pendingAutoCheckTimers.delete(accountId);
    if (runningAutoCheck.has(accountId)) {
      rerunAutoCheck.add(accountId);
      return;
    }
    runningAutoCheck.add(accountId);
    void applyScannedAliases(accountId)
      .then((res) => {
        if (res && res.added.length) {
          console.log(`[aliases] 账户 ${accountId} 自动发现并添加 ${res.added.length} 个别名: ${res.added.slice(0, 12).map((a) => a.email).join(', ')}${res.added.length > 12 ? ` …(+${res.added.length - 12})` : ''}`);
        }
      })
      .catch((err) => {
        console.warn(`[aliases] 账户 ${accountId} 自动扫描别名失败:`, (err as Error).message);
      })
      .finally(() => {
        runningAutoCheck.delete(accountId);
        if (rerunAutoCheck.delete(accountId)) {
          scheduleAutoAliasCheck(accountId);
        }
      });
  }, AUTO_CHECK_DEBOUNCE_MS);
  timer.unref?.();
  pendingAutoCheckTimers.set(accountId, timer);
}
