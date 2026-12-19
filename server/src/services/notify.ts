import { createHmac } from 'node:crypto';
import { and, arrayContains, eq } from 'drizzle-orm';
import { z } from 'zod';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { channels, messageInsights, messages, type Channel, type Draft } from '../db/schema.js';
import { L } from '../i18n/index.js';
import { decryptSecret, encryptSecret } from '../lib/crypto.js';
import { OutboundError, safeRequest, type SafeResponse } from '../lib/safe-fetch.js';
import { compressEmailForTelegram, extractCleanMessageBody, LONG_EMAIL_DIGEST_THRESHOLD } from './ai.js';
import { isIgnoredSender } from './contacts.js';
import { enqueue, registerJob, RetryableError } from './jobs.js';
import { tgPreviewUrl } from './telegram-preview.js';

const EVENT_LABELS = () => ({
  'message.received': L('收到新邮件（所有收件箱新邮件）', 'New mail (all inbox messages)'),
  'message.important': L('AI 判定为高优先级的新邮件', 'New mail marked high priority by AI'),
  'message.verification': L('收到验证码', 'Verification code received'),
  'draft.pending': L('Agent 提交了待审批的邮件', 'An agent submitted mail for approval'),
  'draft.sent': L('邮件已发送', 'Mail sent'),
  'draft.failed': L('邮件发送失败', 'Mail failed to send'),
  'followup.due': L('跟进提醒到期，发出的邮件还没有回复', 'Follow-up due: no reply to a sent message yet'),
  'ai.budget': L('AI 预算预警和自动分析暂停', 'AI budget warnings and analysis pauses'),
  'account.error': L('邮箱账户连接异常', 'Mailbox connection problem'),
  'report.daily': L('每日邮件日报', 'Daily mail report'),
  'report.weekly': L('每周邮件周报', 'Weekly mail report'),
});

/** 事件名 → 当前语言的说明 */
export const eventLabels = (): Record<EventName, string> => EVENT_LABELS();
export const EVENT_NAMES = Object.keys(EVENT_LABELS()) as EventName[];

export type EventName = keyof ReturnType<typeof EVENT_LABELS>;

const url = z.url({ error: () => L('地址格式不正确', 'Invalid URL') });

export const channelConfigs = {
  bark: z.object({
    server: url.default('https://api.day.app'),
    key: z
      .string()
      .trim()
      .min(1, { error: () => L('请填写 Bark Key', 'Enter the Bark key') }),
  }),
  wecom: z.object({
    webhook: url.refine((u) => u.includes('qyapi.weixin.qq.com'), {
      error: () => L('请填写企业微信群机器人的 Webhook 地址', 'Enter the WeCom group bot webhook URL'),
    }),
  }),
  dingtalk: z.object({
    webhook: url.refine((u) => u.includes('oapi.dingtalk.com/robot/send'), {
      error: () => L('请填写钉钉群机器人的 Webhook 地址', 'Enter the DingTalk group bot webhook URL'),
    }),
    // 安全设置选了「加签」时的 SEC 开头密钥
    secret: z.string().trim().optional(),
  }),
  feishu: z.object({ webhook: url, secret: z.string().trim().optional() }),
  telegram: z.object({
    botToken: z
      .string()
      .trim()
      .min(1, { error: () => L('请填写 Bot Token', 'Enter the bot token') }),
    chatId: z
      .string()
      .trim()
      .min(1, { error: () => L('请填写 Chat ID', 'Enter the chat ID') })
      .refine((v) => parseTelegramChatIds(v).length > 0, { error: () => L('请填写 Chat ID', 'Enter the chat ID') }),
    // 服务器无法直连 Telegram 时可以填反向代理地址
    apiBase: url.default('https://api.telegram.org'),
  }),
  webhook: z.object({ url, secret: z.string().trim().optional() }),
};

export type ChannelType = keyof typeof channelConfigs;
export const CHANNEL_TYPES = Object.keys(channelConfigs) as ChannelType[];

export type Notice = {
  event: string;
  title: string;
  body: string;
  url?: string;
  // 可一键复制的内容（验证码）
  copy?: string;
  data?: Record<string, unknown>;
};

export function parseChannelConfig(type: string, input: unknown) {
  const schema = channelConfigs[type as ChannelType];
  if (!schema) throw new Error(L(`不支持的渠道类型 ${type}`, `Unsupported channel type ${type}`));
  // 表单里清空的可选字段会以空串提交，按未填写处理以便使用默认值
  const cleaned = Object.fromEntries(Object.entries((input ?? {}) as Record<string, unknown>).filter(([, v]) => v !== '' && v != null));
  return schema.parse(cleaned);
}

export function encryptChannelConfig(cfg: object) {
  return encryptSecret(JSON.stringify(cfg));
}

export function readChannelConfig(ch: Channel): Record<string, string> {
  return JSON.parse(decryptSecret(ch.configEnc));
}

/** 返回给前端时隐藏密钥，只保留前后几位 */
export function maskedConfig(ch: Channel) {
  const cfg = readChannelConfig(ch);
  const mask = (v: string) => (v.length > 12 ? `${v.slice(0, 4)}…${v.slice(-4)}` : '••••');
  const secretKeys = new Set(['key', 'secret', 'botToken', 'webhook', 'url']);
  return Object.fromEntries(Object.entries(cfg).map(([k, v]) => [k, secretKeys.has(k) && v ? mask(String(v)) : v]));
}

async function post(target: string, body: unknown, headers: Record<string, string> = {}) {
  let res: SafeResponse;
  try {
    res = await safeRequest({
      url: target,
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      allowPrivate: config.allowPrivateWebhooks,
    });
  } catch (err) {
    if (err instanceof OutboundError && err.code === 'blocked')
      throw new Error(
        L(
          `${err.message}。确实要推送到内网服务时，设置环境变量 ALLOW_PRIVATE_WEBHOOKS=true`,
          `${err.message}. To push to a private network service, set ALLOW_PRIVATE_WEBHOOKS=true`,
        ),
      );
    // 请求已经发出但没等到响应时不重试，免得重复推送
    if (err instanceof OutboundError && (err.code === 'bad_url' || err.code === 'unconfirmed')) throw err;
    throw new RetryableError(L(`无法连接：${(err as Error).message}`, `Connection failed: ${(err as Error).message}`));
  }
  const text = res.text;
  // 不跟随跳转：Webhook 地址应该直接可用
  if (res.status >= 300 && res.status < 400)
    throw new Error(L(`HTTP ${res.status}：地址发生了跳转，请填写最终地址`, `HTTP ${res.status}: the URL redirects; enter the final URL`));
  if (res.status === 429 || res.status >= 500) throw new RetryableError(`HTTP ${res.status}：${text.slice(0, 200)}`);
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}：${text.slice(0, 200)}`);
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function plain(n: Notice) {
  return [n.title, n.body, n.url].filter(Boolean).join('\n');
}

export function parseTelegramChatIds(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,;\s]+/)) {
    const id = part.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function escapeTelegramHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function truncateForTelegramHtml(raw: string, maxEscapedLen: number): string {
  if (escapeTelegramHtml(raw).length <= maxEscapedLen) return escapeTelegramHtml(raw);
  if (maxEscapedLen <= 1) return '';
  let lo = 0;
  let hi = Math.min(raw.length, maxEscapedLen);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    // 避免把 UTF-16 代理对拆开
    const end = mid < raw.length && raw.charCodeAt(mid - 1) >= 0xd800 && raw.charCodeAt(mid - 1) <= 0xdbff ? mid - 1 : mid;
    if (escapeTelegramHtml(`${raw.slice(0, end)}…`).length <= maxEscapedLen) lo = mid;
    else hi = mid - 1;
  }
  const finalEnd = lo > 0 && lo < raw.length && raw.charCodeAt(lo - 1) >= 0xd800 && raw.charCodeAt(lo - 1) <= 0xdbff ? lo - 1 : lo;
  return finalEnd > 0 ? escapeTelegramHtml(`${raw.slice(0, finalEnd)}…`) : '';
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isPublicButtonUrl(raw?: string): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return true;
    if (u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase();
    return h !== 'localhost' && h !== '127.0.0.1' && h !== '::1' && h !== '[::1]' && !h.endsWith('.localhost');
  } catch {
    return false;
  }
}

export type TelegramInlineButton =
  | { text: string; copy_text: { text: string } }
  | { text: string; web_app: { url: string } }
  | { text: string; url: string };

type NoticeAiData = {
  messageId?: number;
  mailbox?: string;
  security?: string;
  category?: string;
  categoryLabel?: string;
  priority?: string;
  summary?: string;
  needsReply?: boolean;
  extracted?: {
    codes?: unknown;
    amounts?: Array<{ value: number; currency: string; label?: string }>;
    dueDate?: string | null;
    trackingNumbers?: unknown;
    actionItems?: unknown;
  };
};

function highlightCodesHtml(escapedHtml: string, codes: string[]): string {
  if (!codes.length) return escapedHtml;
  const sortedEscaped = [...codes]
    .sort((a, b) => b.length - a.length)
    .map((c) => escapeTelegramHtml(c))
    .filter((c) => c.length > 0 && !/[&<>]/.test(c));
  if (!sortedEscaped.length) return escapedHtml;
  const re = new RegExp(`(^|[^A-Za-z0-9&#>])(${sortedEscaped.map(escapeRegExp).join('|')})(?=$|[^A-Za-z0-9;<])`, 'g');
  return escapedHtml.replace(re, '$1<code>$2</code>');
}

export function buildTelegramPayload(n: Notice, opts?: { previewUrl?: string | null; content?: string | null; compressed?: boolean }) {
  const aiData = (n.data ?? undefined) as NoticeAiData | undefined;
  const dangerous = aiData?.security === 'dangerous';
  const codes: string[] = [];
  const addCode = (c: unknown) => {
    if (typeof c !== 'string') return;
    const trimmed = c.trim();
    if (!trimmed || codes.includes(trimmed) || codes.length >= 4) return;
    codes.push(trimmed);
  };
  if (!dangerous) {
    addCode(n.copy);
    if (Array.isArray(aiData?.extracted?.codes)) {
      for (const c of aiData.extracted.codes) addCode(c);
    }
  }

  const trackingNumbers: string[] = [];
  if (!dangerous && Array.isArray(aiData?.extracted?.trackingNumbers)) {
    for (const raw of aiData.extracted.trackingNumbers) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed || codes.includes(trimmed) || trackingNumbers.includes(trimmed) || trackingNumbers.length >= 2) continue;
      trackingNumbers.push(trimmed);
    }
  }

  const titleHtml = `<b>${truncateForTelegramHtml(n.title || '', 500)}</b>`;
  let bodyHtml = '';
  const isStructuredEmail = Boolean(aiData && (aiData.summary || aiData.categoryLabel || opts?.content || typeof aiData.messageId === 'number'));

  if (isStructuredEmail && aiData) {
    const preLines: string[] = [];
    const postLines: string[] = [];

    if (aiData.security && aiData.security !== 'safe') {
      preLines.push(`⚠️ <b>${escapeTelegramHtml(L('疑似钓鱼邮件，请勿点击其中的链接', 'Suspected phishing — do not click links'))}</b>`);
    }

    const tags: string[] = [];
    if (aiData.categoryLabel) tags.push(`🏷 ${escapeTelegramHtml(aiData.categoryLabel)}`);
    if (aiData.priority === 'high') tags.push(`🔴 ${escapeTelegramHtml(L('高优先级', 'High priority'))}`);
    if (aiData.needsReply === true) tags.push(`⏳ ${escapeTelegramHtml(L('需回复', 'Needs reply'))}`);
    if (tags.length) preLines.push(tags.join(' · '));

    if (aiData.mailbox) preLines.push(`📬 ${truncateForTelegramHtml(aiData.mailbox, 160)}`);
    if (codes.length) {
      preLines.push(`🔑 ${escapeTelegramHtml(L('验证码：', 'Code: '))}${codes.map((c) => `<code>${escapeTelegramHtml(c)}</code>`).join(' / ')}`);
    }

    if (!dangerous) {
      const amounts = Array.isArray(aiData.extracted?.amounts)
        ? aiData.extracted.amounts.filter((a) => a && typeof a.value === 'number' && typeof a.currency === 'string').slice(0, 3)
        : [];
      if (amounts.length) {
        postLines.push(
          `💰 ${amounts
            .map((a) => escapeTelegramHtml(`${a.currency} ${a.value}${a.label ? `（${a.label}）` : ''}`))
            .join('、')}`,
        );
      }

      if (trackingNumbers.length) {
        postLines.push(
          `📦 ${escapeTelegramHtml(L('单号：', 'Tracking: '))}${trackingNumbers.map((t) => `<code>${escapeTelegramHtml(t)}</code>`).join(' / ')}`,
        );
      }

      if (aiData.extracted?.dueDate) {
        postLines.push(`⏰ ${escapeTelegramHtml(L('截止：', 'Due: '))}${truncateForTelegramHtml(String(aiData.extracted.dueDate), 120)}`);
      }

      const actionItems = Array.isArray(aiData.extracted?.actionItems)
        ? aiData.extracted.actionItems
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim())
            .slice(0, 3)
        : [];
      if (actionItems.length) {
        postLines.push(`✅ ${escapeTelegramHtml(L('待办：', 'Action: '))}${truncateForTelegramHtml(actionItems.join('；'), 500)}`);
      }
    }

    const fixedLen = titleHtml.length + [...preLines, ...postLines].join('\n').length + 80;
    const contentBudget = Math.max(300, 3750 - fixedLen);
    const contentLines: string[] = [];
    const summaryText = typeof aiData.summary === 'string' ? aiData.summary.trim() : '';
    const rawContent = !dangerous && typeof opts?.content === 'string' ? opts.content.trim() : '';

    if (dangerous) {
      if (summaryText) {
        const label = `📝 <b>${escapeTelegramHtml(L('摘要：', 'Summary: '))}</b>`;
        contentLines.push(`${label}${truncateForTelegramHtml(summaryText, Math.max(120, contentBudget - label.length))}`);
      }
    } else if (rawContent) {
      if (opts?.compressed) {
        const label = `📝 <b>${escapeTelegramHtml(L('AI 精炼：', 'AI Digest: '))}</b>\n`;
        const part = highlightCodesHtml(truncateForTelegramHtml(rawContent, Math.max(120, contentBudget - label.length)), codes);
        contentLines.push(`${label}${part}`);
      } else if (summaryText && rawContent.length > 400 && contentBudget > 700) {
        const tldrLabel = `📝 <b>${escapeTelegramHtml(L('摘要：', 'Summary: '))}</b>`;
        const tldr = `${tldrLabel}${truncateForTelegramHtml(summaryText, 300)}`;
        const fullLabel = `📄 <b>${escapeTelegramHtml(L('正文：', 'Body: '))}</b>\n`;
        const fullBudget = Math.max(200, contentBudget - tldr.length - fullLabel.length - 8);
        const fullPart = highlightCodesHtml(truncateForTelegramHtml(rawContent, fullBudget), codes);
        contentLines.push(tldr, `${fullLabel}${fullPart}`);
      } else {
        const fullLabel = `📄 <b>${escapeTelegramHtml(L('正文：', 'Body: '))}</b>\n`;
        const part = highlightCodesHtml(truncateForTelegramHtml(rawContent, Math.max(120, contentBudget - fullLabel.length)), codes);
        contentLines.push(`${fullLabel}${part}`);
      }
    } else if (summaryText) {
      const label = `📝 <b>${escapeTelegramHtml(L('AI 摘要：', 'AI Summary: '))}</b>`;
      contentLines.push(`${label}${truncateForTelegramHtml(summaryText, Math.max(120, contentBudget - label.length))}`);
    } else if (n.body) {
      contentLines.push(highlightCodesHtml(truncateForTelegramHtml(n.body, contentBudget), codes));
    }

    bodyHtml = [preLines.join('\n'), contentLines.join('\n\n'), postLines.join('\n')].filter(Boolean).join('\n\n');
  } else {
    const maxBodyEscaped = Math.max(200, 3800 - titleHtml.length);
    bodyHtml = highlightCodesHtml(truncateForTelegramHtml(n.body || '', maxBodyEscaped), codes);

    if (codes.length) {
      const primaryEscaped = escapeTelegramHtml(codes[0]!);
      if (!bodyHtml.includes(`<code>${primaryEscaped}</code>`)) {
        const codeLine = `${L('验证码：', 'Code: ')}<code>${primaryEscaped}</code>`;
        bodyHtml = bodyHtml ? `${codeLine}\n${bodyHtml}` : codeLine;
      }
    }
  }

  const text = [titleHtml, bodyHtml].filter(Boolean).join('\n\n');

  const inlineKeyboard: TelegramInlineButton[][] = [];
  for (const code of codes) {
    inlineKeyboard.push([{ text: `📋 ${code}`, copy_text: { text: code } }]);
  }
  for (const track of trackingNumbers) {
    if (inlineKeyboard.length >= 4) break;
    inlineKeyboard.push([{ text: `📦 ${track}`, copy_text: { text: track } }]);
  }

  const messageId = typeof aiData?.messageId === 'number' ? aiData.messageId : undefined;
  const previewUrl = opts && 'previewUrl' in opts ? (opts.previewUrl ?? null) : messageId ? tgPreviewUrl(messageId) : null;
  const actionRow: TelegramInlineButton[] = [];
  if (previewUrl) actionRow.push({ text: L('预览邮件', 'Preview'), web_app: { url: previewUrl } });
  if (isPublicButtonUrl(n.url)) actionRow.push({ text: L('打开 DaMail', 'Open DaMail'), url: n.url });
  if (actionRow.length) inlineKeyboard.push(actionRow);

  return {
    parse_mode: 'HTML' as const,
    text,
    disable_web_page_preview: true,
    ...(inlineKeyboard.length ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {}),
  };
}

const DIGEST_CACHE_TTL_MS = 10 * 60_000;
const inflightDigest = new Map<number, Promise<string | null>>();
const digestMemCache = new Map<number, { value: string; exp: number }>();

function cacheDigestMem(messageId: number, value: string) {
  if (digestMemCache.size >= 200) {
    const oldest = digestMemCache.keys().next().value;
    if (oldest !== undefined) digestMemCache.delete(oldest);
  }
  digestMemCache.set(messageId, { value, exp: Date.now() + DIGEST_CACHE_TTL_MS });
}

export async function resolveTelegramEmailContent(n: Notice): Promise<{ content: string; compressed: boolean } | null> {
  const aiData = (n.data ?? undefined) as NoticeAiData | undefined;
  const messageId = typeof aiData?.messageId === 'number' ? aiData.messageId : undefined;
  if (!messageId || aiData?.security === 'dangerous') return null;

  const m = await db.query.messages.findFirst({ where: eq(messages.id, messageId) });
  if (!m) return null;

  const cleaned = extractCleanMessageBody(m);
  if (!cleaned) return null;

  if (escapeTelegramHtml(cleaned).length <= LONG_EMAIL_DIGEST_THRESHOLD) {
    return { content: cleaned, compressed: false };
  }

  // 1. 优先复用首次 AI 分析顺手产出的 digest（零额外 AI 请求）
  const insightRow = await db.query.messageInsights.findFirst({ where: eq(messageInsights.messageId, messageId) });
  const dbDigest = insightRow?.extracted?.digest?.trim();
  if (dbDigest) {
    return { content: dbDigest, compressed: true };
  }

  // 2. 其次命中进程内存缓存（应对未落库或历史补压结果）
  const mem = digestMemCache.get(messageId);
  if (mem && mem.exp > Date.now()) {
    return { content: mem.value, compressed: true };
  }

  // 3. 兜底压缩：同 messageId 并发去重，避免多渠道同时推送触发重复 AI 调用
  const ignored = await isIgnoredSender(m.fromAddress).catch(() => false);
  if (ignored) {
    return { content: cleaned, compressed: false };
  }

  let job = inflightDigest.get(messageId);
  if (!job) {
    job = (async () => {
      try {
        const compressed = await compressEmailForTelegram(m, aiData?.mailbox ?? '', 2200);
        if (!compressed) return null;
        cacheDigestMem(messageId, compressed);
        if (insightRow) {
          await db
            .update(messageInsights)
            .set({ extracted: { ...insightRow.extracted, digest: compressed } })
            .where(eq(messageInsights.messageId, messageId))
            .catch(() => {});
        }
        return compressed;
      } catch (err) {
        console.warn('[notify][telegram] AI 压缩失败，回退为截断正文:', (err as Error).message);
        return null;
      } finally {
        inflightDigest.delete(messageId);
      }
    })();
    inflightDigest.set(messageId, job);
  }

  const compressed = await job;
  if (compressed) {
    return { content: compressed, compressed: true };
  }

  return { content: cleaned, compressed: false };
}

export async function sendToChannel(ch: Channel, n: Notice) {
  const cfg = readChannelConfig(ch);
  switch (ch.type as ChannelType) {
    case 'bark': {
      const r = await post(`${cfg.server!.replace(/\/+$/, '')}/push`, {
        device_key: cfg.key,
        title: n.title,
        body: n.body,
        url: n.url,
        group: 'DaMail',
        ...(n.copy ? { copy: n.copy, autoCopy: '1' } : {}),
      });
      if (r.code !== 200) throw new Error(L(`Bark 返回错误：${r.message ?? JSON.stringify(r)}`, `Bark error: ${r.message ?? JSON.stringify(r)}`));
      return;
    }
    case 'wecom': {
      const content = [`**${n.title}**`, n.body, ...(n.url ? [L(`[打开 DaMail](${n.url})`, `[Open DaMail](${n.url})`)] : [])].join('\n');
      const r = await post(cfg.webhook!, { msgtype: 'markdown', markdown: { content } });
      if (r.errcode !== 0) throw new Error(L(`企业微信返回错误：${r.errmsg ?? JSON.stringify(r)}`, `WeCom error: ${r.errmsg ?? JSON.stringify(r)}`));
      return;
    }
    case 'dingtalk': {
      // 正文末尾固定带 DaMail，机器人安全设置用「自定义关键词」时填 DaMail 即可
      const text = [
        `### ${n.title}`,
        n.body.replace(/\n/g, '  \n'),
        n.url ? L(`[打开 DaMail](${n.url})`, `[Open DaMail](${n.url})`) : L('> 来自 DaMail', '> From DaMail'),
      ].join('\n\n');
      let target = cfg.webhook!;
      if (cfg.secret) {
        // 钉钉加签：以 secret 为密钥对 "timestamp\nsecret" 做 HMAC-SHA256，时间戳是毫秒
        const timestamp = Date.now().toString();
        const sign = createHmac('sha256', cfg.secret).update(`${timestamp}\n${cfg.secret}`).digest('base64');
        target += `${target.includes('?') ? '&' : '?'}timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`;
      }
      const r = await post(target, { msgtype: 'markdown', markdown: { title: n.title, text } });
      if (r.errcode !== 0) throw new Error(L(`钉钉返回错误：${r.errmsg ?? JSON.stringify(r)}`, `DingTalk error: ${r.errmsg ?? JSON.stringify(r)}`));
      return;
    }
    case 'feishu': {
      const body: Record<string, unknown> = { msg_type: 'text', content: { text: plain(n) } };
      if (cfg.secret) {
        // 飞书签名校验：以 "timestamp\nsecret" 为密钥对空串做 HMAC-SHA256
        const timestamp = Math.floor(Date.now() / 1000).toString();
        body.timestamp = timestamp;
        body.sign = createHmac('sha256', `${timestamp}\n${cfg.secret}`).update('').digest('base64');
      }
      const r = await post(cfg.webhook!, body);
      if ((r.code ?? r.StatusCode) !== 0) throw new Error(L(`飞书返回错误：${r.msg ?? JSON.stringify(r)}`, `Feishu error: ${r.msg ?? JSON.stringify(r)}`));
      return;
    }
    case 'telegram': {
      const chatIds = parseTelegramChatIds(cfg.chatId ?? '');
      if (!chatIds.length) throw new Error(L('请填写 Chat ID', 'Enter the chat ID'));
      const resolved = await resolveTelegramEmailContent(n).catch(() => null);
      const payload = buildTelegramPayload(n, resolved ? { content: resolved.content, compressed: resolved.compressed } : undefined);
      const base = `${cfg.apiBase!.replace(/\/+$/, '')}/bot${cfg.botToken}/sendMessage`;
      const results = await Promise.allSettled(
        chatIds.map(async (chatId) => {
          const r = await post(base, {
            chat_id: chatId,
            ...payload,
          });
          if (r.ok !== true)
            throw new Error(L(`Telegram 返回错误：${r.description ?? JSON.stringify(r)}`, `Telegram error: ${r.description ?? JSON.stringify(r)}`));
        }),
      );
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failed.length === results.length) throw failed[0]!.reason;
      if (failed.length > 0) console.error('[notify][telegram] partial send failure:', failed.map((f) => String(f.reason)));
      return;
    }
    case 'webhook': {
      const payload = JSON.stringify({ ...n, timestamp: new Date().toISOString() });
      // 请求头只能是 ASCII
      const headers: Record<string, string> = { 'x-damail-event': encodeURIComponent(n.event) };
      // 接收方用同一个 secret 对原始请求体做 HMAC-SHA256 校验来源
      if (cfg.secret) headers['x-damail-signature'] = `sha256=${createHmac('sha256', cfg.secret).update(payload).digest('hex')}`;
      await post(cfg.url!, payload, headers);
      return;
    }
    default:
      throw new Error(L(`不支持的渠道类型 ${ch.type}`, `Unsupported channel type ${ch.type}`));
  }
}

registerJob(
  'notify',
  async (payload) => {
    const ch = await db.query.channels.findFirst({ where: eq(channels.id, Number(payload.channelId)) });
    if (!ch) throw new Error(L('渠道已删除', 'Channel deleted'));
    if (!ch.enabled) return { skipped: L('渠道已停用', 'Channel disabled') };
    await sendToChannel(ch, payload.notice as Notice);
    return { channel: ch.name };
  },
  4,
);

export async function notifyChannel(channelId: number, notice: Notice) {
  await enqueue('notify', { channelId, notice });
}

/** 发布全局事件：投递给订阅了该事件的所有渠道 */
export async function emitEvent(event: EventName, notice: Omit<Notice, 'event'>) {
  const list = await db
    .select({ id: channels.id })
    .from(channels)
    .where(and(eq(channels.enabled, true), arrayContains(channels.events, [event])));
  for (const ch of list) await notifyChannel(ch.id, { ...notice, event });
}

export function appUrl(path: string) {
  return `${config.publicUrl.replace(/\/+$/, '')}${path}`;
}

const DRAFT_TITLE = () => ({
  'draft.pending': L('待审批', 'Awaiting approval'),
  'draft.sent': L('已发送', 'Sent'),
  'draft.failed': L('发送失败', 'Failed to send'),
});

/** 草稿状态变化的通知：不包含正文，只带收件人和主题 */
export function emitDraftEvent(event: keyof ReturnType<typeof DRAFT_TITLE>, d: Draft) {
  const to = d.to.map((a) => a.name || a.address).join(L('、', ', ')) || L('(无收件人)', '(no recipients)');
  const lines = [L(`收件人：${to}`, `To: ${to}`)];
  if (event === 'draft.pending' && d.note) lines.push(L(`说明：${d.note}`, `Note: ${d.note}`));
  if (event === 'draft.failed' && d.error) lines.push(L(`原因：${d.error}`, `Reason: ${d.error}`));
  void emitEvent(event, {
    title: `${DRAFT_TITLE()[event]}${L('：', ': ')}${d.subject || L('(无主题)', '(no subject)')}`,
    body: lines.join('\n'),
    url: appUrl('/outbox'),
    data: { draftId: d.id, accountId: d.accountId, status: d.status, source: d.source, subject: d.subject, to: d.to },
  }).catch((err) => console.error('[notify]', err));
}
