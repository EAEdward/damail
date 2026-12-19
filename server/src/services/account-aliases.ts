import { eq, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, type AliasKind, type Message } from '../db/schema.js';

export type { AliasKind };
export type AccountAlias = { email: string; name?: string; kind?: AliasKind; source?: 'manual' | 'auto' };
export type AliasAccount = {
  email: string;
  aliases?: AccountAlias[] | null;
};

/** 规范化基础邮箱地址（不区分大小写；剥离 +tag；Gmail 忽略用户名中的点且 googlemail.com 归入 gmail.com） */
export function baseCanonicalEmail(raw: string): string {
  const lower = raw.trim().toLowerCase();
  const at = lower.lastIndexOf('@');
  if (at <= 0 || at === lower.length - 1) return '';
  let local = lower.slice(0, at);
  let domain = lower.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  const plus = local.indexOf('+');
  if (plus >= 0) local = local.slice(0, plus);
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return local ? `${local}@${domain}` : '';
}

/** 账户配置中的全部邮箱地址（主邮箱在第 0 位 + 别名列表，按大小写去重） */
export function accountConfiguredAddresses(acc: AliasAccount): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [acc.email, ...(acc.aliases ?? []).map((a) => a.email)]) {
    const addr = raw.trim();
    const lower = addr.toLowerCase();
    if (!addr || seen.has(lower)) continue;
    seen.add(lower);
    out.push(addr);
  }
  return out;
}

export type AliasKeyResolver = {
  resolve: (raw: string) => string;
  exactList: string[];
  primaryKey: string;
  secondaryKeys: string[];
  allKeys: string[];
  keyToAddrsLower: Map<string, string[]>;
};

/**
 * 为某个账户构造别名归属解析器：
 * - 若账户显式配置了带 +tag 的地址或同规范形式的多条别名，这些地址按精确小写匹配，不相互合并；
 * - 其余地址归约到基础规范地址（如 Gmail 的点变体自动并入对应配置的邮箱）。
 */
export function buildAliasKeyResolver(configuredAddrs: string[]): AliasKeyResolver {
  const lowerList = configuredAddrs.map((a) => a.trim().toLowerCase()).filter(Boolean);
  const baseCounts = new Map<string, number>();
  for (const a of lowerList) {
    const b = baseCanonicalEmail(a);
    if (b) baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1);
  }

  const exactList: string[] = [];
  const exactSet = new Set<string>();
  for (const a of lowerList) {
    const b = baseCanonicalEmail(a);
    if (a.includes('+') || (b && (baseCounts.get(b) ?? 0) > 1)) {
      if (!exactSet.has(a)) {
        exactSet.add(a);
        exactList.push(a);
      }
    }
  }

  const resolve = (raw: string): string => {
    const lower = raw.trim().toLowerCase();
    if (!lower) return '';
    if (exactSet.has(lower)) return lower;
    return baseCanonicalEmail(lower);
  };

  const primaryKey = lowerList[0] ? resolve(lowerList[0]) : '';
  const secondaryKeys: string[] = [];
  const seenSecondary = new Set<string>();
  const keyToAddrsLower = new Map<string, string[]>();

  for (const a of lowerList) {
    const k = resolve(a);
    if (!k) continue;
    const arr = keyToAddrsLower.get(k);
    if (arr) arr.push(a);
    else keyToAddrsLower.set(k, [a]);
    if (k !== primaryKey && !seenSecondary.has(k)) {
      seenSecondary.add(k);
      secondaryKeys.push(k);
    }
  }

  const allKeys = primaryKey ? [primaryKey, ...secondaryKeys] : secondaryKeys;
  return { resolve, exactList, primaryKey, secondaryKeys, allKeys, keyToAddrsLower };
}

/** 与 buildAliasKeyResolver.resolve 等价的 SQL 表达式 */
export function canonEmailSql(expr: SQL, exactList: string[]): SQL {
  const clean = sql`lower(trim(${expr}))`;
  const localPart = sql`split_part(${clean}, '@', 1)`;
  const domainPart = sql`split_part(${clean}, '@', 2)`;
  const baseLocal = sql`split_part(${localPart}, '+', 1)`;
  const base = sql`(CASE
    WHEN position('@' in trim(${expr})) <= 1 THEN ''
    WHEN ${domainPart} IN ('gmail.com', 'googlemail.com') THEN replace(${baseLocal}, '.', '') || '@gmail.com'
    ELSE ${baseLocal} || '@' || ${domainPart}
  END)`;
  if (!exactList.length) return base;
  return sql`(CASE WHEN ${clean} = ANY(${sql.param(exactList)}::text[]) THEN ${clean} ELSE ${base} END)`;
}

/**
 * 在 PostgreSQL 中为一封邮件计算归属的规范别名 key 列表（text[]，至少包含一个归属）。
 * mTbl / fTbl 为 SQL 表引用或别名（如 sql`${messages}` 或 sql`m`）。
 */
export function assignedAliasKeysSql(mTbl: SQL, fTbl: SQL, acc: AliasAccount): SQL {
  const addrs = accountConfiguredAddresses(acc);
  const { exactList, primaryKey, secondaryKeys, allKeys } = buildAliasKeyResolver(addrs);
  if (!primaryKey) return sql`ARRAY[]::text[]`;
  if (!secondaryKeys.length) return sql`ARRAY[${primaryKey}::text]`;

  const fromCanon = canonEmailSql(sql`coalesce(${mTbl}.from_address, '')`, exactList);
  const allKeysSql = sql`${sql.param(allKeys)}::text[]`;
  const secondaryKeysSql = sql`${sql.param(secondaryKeys)}::text[]`;
  const visCanon = canonEmailSql(sql`coalesce(r.el->>'address', '')`, exactList);
  const delivCanon = canonEmailSql(sql`d.addr`, exactList);

  return sql`(CASE
    WHEN coalesce(${fTbl}.special_use, '') IN ('\\Sent', '\\Drafts') THEN
      CASE
        WHEN ${fromCanon} = ANY(${secondaryKeysSql}) THEN ARRAY[${fromCanon}]
        ELSE ARRAY[${primaryKey}::text]
      END
    ELSE
      coalesce(
        nullif(ARRAY(
          SELECT DISTINCT ${visCanon}
          FROM jsonb_array_elements(coalesce(${mTbl}."to", '[]'::jsonb) || coalesce(${mTbl}.cc, '[]'::jsonb)) AS r(el)
          WHERE ${visCanon} = ANY(${allKeysSql})
        ), ARRAY[]::text[]),
        nullif(ARRAY(
          SELECT DISTINCT ${delivCanon}
          FROM jsonb_array_elements_text(coalesce(${mTbl}.list_info->'deliveredTo', '[]'::jsonb)) AS d(addr)
          WHERE ${delivCanon} = ANY(${secondaryKeysSql})
        ), ARRAY[]::text[]),
        CASE
          WHEN ${fromCanon} = ANY(${secondaryKeysSql}) THEN ARRAY[${fromCanon}]
          ELSE ARRAY[${primaryKey}::text]
        END
      )
  END)`;
}

/** 与 assignedAliasKeysSql 完全一致的 TypeScript 归属判断，返回命中的配置地址（小写） */
export function classifyMessageAliases(
  m: Pick<Message, 'fromAddress' | 'to' | 'cc' | 'listInfo'>,
  folderSpecialUse: string | null | undefined,
  acc: AliasAccount,
): string[] {
  const addrs = accountConfiguredAddresses(acc);
  const { resolve, primaryKey, secondaryKeys, allKeys, keyToAddrsLower } = buildAliasKeyResolver(addrs);
  if (!primaryKey) return [];

  const expand = (keys: string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const k of keys) {
      for (const a of keyToAddrsLower.get(k) ?? []) {
        if (!seen.has(a)) {
          seen.add(a);
          out.push(a);
        }
      }
    }
    return out;
  };

  if (!secondaryKeys.length) return expand([primaryKey]);

  const secondarySet = new Set(secondaryKeys);
  const allSet = new Set(allKeys);
  const fromKey = resolve(m.fromAddress ?? '');

  if (folderSpecialUse === '\\Sent' || folderSpecialUse === '\\Drafts') {
    return expand([secondarySet.has(fromKey) ? fromKey : primaryKey]);
  }

  const visKeys: string[] = [];
  for (const a of [...m.to, ...m.cc]) {
    const k = resolve(a.address ?? '');
    if (allSet.has(k) && !visKeys.includes(k)) visKeys.push(k);
  }
  if (visKeys.length) return expand(visKeys);

  const delivKeys: string[] = [];
  for (const d of m.listInfo?.deliveredTo ?? []) {
    const k = resolve(d);
    if (secondarySet.has(k) && !delivKeys.includes(k)) delivKeys.push(k);
  }
  if (delivKeys.length) return expand(delivKeys);

  return expand([secondarySet.has(fromKey) ? fromKey : primaryKey]);
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * 解析环境变量 ACCOUNT_ALIASES：
 * 1. JSON 对象：`{"main@gmail.com": ["a1@gmail.com", {"email": "a2@domain.com", "name": "Work"}]}`
 * 2. 简写字符串：`main@gmail.com:a1@gmail.com,a2@domain.com;other@qq.com:12345@qq.com`
 */
export function parseEnvAccountAliases(raw: string | undefined): Map<string, AccountAlias[]> {
  const out = new Map<string, AccountAlias[]>();
  const text = raw?.trim();
  if (!text) return out;

  const push = (accountEmail: string, aliasEmail: string, name?: string) => {
    const accLower = accountEmail.trim().toLowerCase();
    const aliasTrimmed = aliasEmail.trim();
    if (!SIMPLE_EMAIL_RE.test(accLower) || !SIMPLE_EMAIL_RE.test(aliasTrimmed)) return;
    if (aliasTrimmed.toLowerCase() === accLower) return;
    const list = out.get(accLower) ?? [];
    if (list.some((x) => x.email.toLowerCase() === aliasTrimmed.toLowerCase())) return;
    list.push({ email: aliasTrimmed, ...(name?.trim() ? { name: name.trim() } : {}) });
    out.set(accLower, list);
  };

  if (text.startsWith('{')) {
    const obj = JSON.parse(text) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('ACCOUNT_ALIASES JSON 必须是 { "主邮箱": [...] } 对象');
    }
    for (const [accEmail, list] of Object.entries(obj)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item === 'string') push(accEmail, item);
        else if (item && typeof item === 'object' && typeof (item as { email?: unknown }).email === 'string') {
          const rec = item as { email: string; name?: unknown };
          push(accEmail, rec.email, typeof rec.name === 'string' ? rec.name : undefined);
        }
      }
    }
    return out;
  }

  for (const entry of text.split(/[;\n]+/)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf(':');
    if (sep <= 0) continue;
    const accEmail = trimmed.slice(0, sep);
    for (const item of trimmed.slice(sep + 1).split(',')) {
      push(accEmail, item);
    }
  }
  return out;
}

/** 启动时把 ACCOUNT_ALIASES 环境变量里的别名增量合并到 accounts.aliases（不覆盖网页端已有配置） */
export async function syncEnvAccountAliases() {
  let map: Map<string, AccountAlias[]>;
  try {
    map = parseEnvAccountAliases(process.env.ACCOUNT_ALIASES);
  } catch (err) {
    console.warn('[aliases] 解析 ACCOUNT_ALIASES 失败:', (err as Error).message);
    return;
  }
  if (!map.size) return;

  const rows = await db.select({ id: accounts.id, email: accounts.email, aliases: accounts.aliases }).from(accounts);
  let updated = 0;
  for (const row of rows) {
    const extra = map.get(row.email.trim().toLowerCase());
    if (!extra?.length) continue;
    const existing = row.aliases ?? [];
    const seen = new Set<string>([row.email.trim().toLowerCase(), ...existing.map((a) => a.email.trim().toLowerCase())]);
    const merged = [...existing];
    let changed = false;
    for (const a of extra) {
      const lower = a.email.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      merged.push(a);
      changed = true;
    }
    if (changed) {
      await db.update(accounts).set({ aliases: merged }).where(eq(accounts.id, row.id));
      updated++;
    }
  }
  if (updated) console.log(`[aliases] 已从 ACCOUNT_ALIASES 同步 ${updated} 个账户的别名`);
}
